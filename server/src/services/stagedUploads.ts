// The upload box: files a user has uploaded but not yet added to the library.
//
// Staging runs every check ingest does (really audio, decodes, not already in
// the library) and reads the tags, but writes nothing to the library. The user
// then reviews each song (edit title/artist/album/cover, preview lyrics, like,
// or remove it) and commits; only then is a Track created. Anything left
// behind is swept after STAGED_TTL_MS.
import { promises as fs } from "node:fs";
import path from "node:path";
import { parseFile } from "music-metadata";
import { Jimp } from "jimp";
import { prisma } from "../lib/prisma.js";
import { env } from "../lib/env.js";
import { stagingDir, uniqueUploadPath } from "../lib/uploadPaths.js";
import { IngestRejectedError, looksLikeAudio, sha256File, verifyDecodes } from "./audioCheck.js";
import { fetchLyrics } from "./lyrics.service.js";
import { recordRejection } from "./ingestLog.js";
import { ImageRejectedError, isSafeImage, MAX_IMAGE_SIDE } from "./playlistCover.js";
import {
  fetchAndStoreLyrics,
  findOrCreateAlbum,
  findOrCreateArtist,
  removeCoverFile,
  translateAndStore,
} from "./scanner.js";
import { queueAutotag } from "./autotag.js";
import { queueLoudness } from "./loudness.js";
import type { StagedUpload } from "../generated/prisma/client.js";

export const STAGED_TTL_MS = 24 * 60 * 60_000;
export const MAX_STAGED_PER_USER = 200;
const COVER_DIR = "staged-covers";
const COVER_SIZE = 1000;

export type StageOutcome =
  | { status: "staged"; item: StagedItem }
  | { status: "duplicate" }
  | { status: "failed"; reason?: string };

export type CommitOutcome =
  | { status: "added"; trackId: string }
  | { status: "duplicate"; trackId: string }
  | { status: "failed"; reason?: string };

/** What the clients see for one staged song. */
export interface StagedItem {
  id: string;
  name: string; // original file name
  title: string;
  artist: string;
  album: string;
  year: number | null;
  duration: number;
  format: string | null;
  bitrate: number | null;
  size: number;
  liked: boolean;
  hasCover: boolean;
  /** Changes whenever the cover does, for cache-busting the preview URL. */
  coverVersion: number;
  lyricsChecked: boolean;
  hasLyrics: boolean;
  createdAt: Date;
}

export function toItem(r: StagedUpload): StagedItem {
  const lyricsFresh = r.lyricsChecked && r.lyricsFor === lyricsKey(r.artist, r.title);
  return {
    id: r.id,
    name: r.originalName,
    title: r.title,
    artist: r.artist,
    album: r.album,
    year: r.year,
    duration: r.duration,
    format: r.format,
    bitrate: r.bitrate,
    size: r.size,
    liked: r.liked,
    hasCover: !!r.coverPath,
    coverVersion: r.updatedAt.getTime(),
    lyricsChecked: lyricsFresh,
    hasLyrics: lyricsFresh && !!(r.lyricsSynced || r.lyricsPlain),
    createdAt: r.createdAt,
  };
}

/** Identity the lyrics preview was looked up under. */
export function lyricsKey(artist: string, title: string): string {
  return `${artist.trim().toLowerCase()}\u0000${title.trim().toLowerCase()}`;
}

/**
 * May this upload's cover replace the cover an album already has? Only when the
 * user explicitly picked the image, and the album is theirs to restyle: an
 * admin, or every track already on it was uploaded by them.
 */
export function mayReplaceAlbumCover(opts: {
  coverCustom: boolean;
  isAdmin: boolean;
  userId: string;
  albumUploaderIds: (string | null)[];
}): boolean {
  if (!opts.coverCustom) return false;
  if (opts.isAdmin) return true;
  return opts.albumUploaderIds.every((id) => id === opts.userId);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function rm(p: string | null | undefined): Promise<void> {
  if (p) await fs.rm(p, { force: true }).catch(() => {});
}

const coverAbs = (rel: string) => path.resolve(env.dataPath, rel);

/** An existing library track that is the same song (title + artist + album). */
async function findSameSong(title: string, artistName: string, albumTitle: string) {
  const artist = await prisma.artist.findUnique({ where: { name: artistName } });
  if (!artist) return null;
  return prisma.track.findFirst({
    where: {
      title: { equals: title, mode: "insensitive" },
      artistId: artist.id,
      album: { is: { title: { equals: albumTitle, mode: "insensitive" } } },
    },
    select: { id: true },
  });
}

/**
 * Check + parse one file already saved under the staging folder and record it
 * for `userId`. On anything but "staged" the file is deleted.
 */
export async function stageFile(
  filePath: string,
  userId: string,
  originalName: string,
): Promise<StageOutcome> {
  const reject = async (reason: string): Promise<StageOutcome> => {
    await rm(filePath);
    recordRejection(originalName, reason, "upload", userId);
    return { status: "failed", reason };
  };
  try {
    if ((await prisma.stagedUpload.count({ where: { userId } })) >= MAX_STAGED_PER_USER) {
      await rm(filePath);
      return {
        status: "failed",
        reason: `You already have ${MAX_STAGED_PER_USER} songs waiting. Add or remove some first.`,
      };
    }
    // Reject anything that isn't genuinely audio (e.g. a renamed executable).
    if (!looksLikeAudio(filePath)) return await reject("Not a recognised audio file");

    const stat = await fs.stat(filePath);
    const contentHash = await sha256File(filePath);
    const [inLibrary, alreadyStaged] = await Promise.all([
      prisma.track.findFirst({ where: { contentHash }, select: { id: true } }),
      prisma.stagedUpload.findFirst({ where: { userId, contentHash }, select: { id: true } }),
    ]);
    if (inLibrary || alreadyStaged) {
      await rm(filePath);
      return { status: "duplicate" };
    }

    const meta = await parseFile(filePath, { duration: true });
    const common = meta.common;
    const fmt = meta.format;
    const artist = (common.artist || common.albumArtist || "").trim() || "Unknown Artist";
    const title =
      (common.title || "").trim() || path.basename(originalName, path.extname(originalName));
    const album = (common.album || "").trim() || "Unknown Album";
    if (await findSameSong(title, artist, album)) {
      await rm(filePath);
      return { status: "duplicate" };
    }

    // Make sure the audio actually decodes (headers can lie).
    await verifyDecodes(filePath, fmt.duration ?? 0);

    const row = await prisma.stagedUpload.create({
      data: {
        userId,
        path: filePath,
        originalName: originalName.slice(0, 300),
        size: stat.size,
        contentHash,
        duration: fmt.duration ?? 0,
        format: path.extname(originalName).slice(1).toLowerCase() || null,
        bitrate: fmt.bitrate ? Math.round(fmt.bitrate / 1000) : null,
        trackNo: common.trackNumber ?? null,
        discNo: common.discNumber ?? null,
        genre: common.genres?.[0]?.slice(0, 100) ?? null,
        year: common.year && common.year > 0 && common.year <= 3000 ? common.year : null,
        title: title.slice(0, 300),
        artist: artist.slice(0, 300),
        album: album.slice(0, 300),
      },
    });

    // Embedded art becomes the preview cover (best-effort).
    const pic = common.picture?.[0];
    if (pic) {
      const rel = await saveEmbeddedCover(row.id, Buffer.from(pic.data), pic.format).catch(() => null);
      if (rel) {
        const updated = await prisma.stagedUpload.update({
          where: { id: row.id },
          data: { coverPath: rel },
        });
        return { status: "staged", item: toItem(updated) };
      }
    }
    return { status: "staged", item: toItem(row) };
  } catch (e) {
    if (e instanceof IngestRejectedError) {
      console.warn(`[upload] rejected ${originalName}: ${e.reason}`);
      return await reject(e.reason);
    }
    await rm(filePath);
    console.error(`[upload] staging failed for ${originalName}:`, (e as Error).message);
    return { status: "failed" };
  }
}

async function saveEmbeddedCover(id: string, data: Buffer, format: string): Promise<string | null> {
  if (!(await isSafeImage(data))) return null;
  const ext = format.includes("png") ? "png" : "jpg";
  const rel = path.join(COVER_DIR, `${id}.${ext}`);
  await fs.mkdir(path.join(env.dataPath, COVER_DIR), { recursive: true });
  await fs.writeFile(coverAbs(rel), data);
  return rel;
}

/** Replace a staged song's cover with an image the user picked. Throws
 *  ImageRejectedError for anything but a PNG/JPEG within the size limits. */
export async function setStagedCover(row: StagedUpload, buffer: Buffer): Promise<StagedUpload> {
  if (!(await isSafeImage(buffer))) {
    throw new ImageRejectedError(
      `Image must be a PNG or JPEG of at most ${MAX_IMAGE_SIDE}×${MAX_IMAGE_SIDE} pixels`,
    );
  }
  const img = await Jimp.read(buffer);
  img.cover({ w: COVER_SIZE, h: COVER_SIZE });
  const rel = path.join(COVER_DIR, `${row.id}.jpg`);
  await fs.mkdir(path.join(env.dataPath, COVER_DIR), { recursive: true });
  await fs.writeFile(coverAbs(rel), await img.getBuffer("image/jpeg"));
  if (row.coverPath && row.coverPath !== rel) await rm(coverAbs(row.coverPath));
  return prisma.stagedUpload.update({
    where: { id: row.id },
    data: { coverPath: rel, coverCustom: true },
  });
}

/** Absolute path of a staged song's preview cover, or null. */
export function stagedCoverFile(row: Pick<StagedUpload, "coverPath">): string | null {
  if (!row.coverPath) return null;
  const dir = path.resolve(env.dataPath, COVER_DIR);
  const abs = coverAbs(row.coverPath);
  return abs.startsWith(dir + path.sep) ? abs : null;
}

/** The lyrics preview for a staged song under its current artist + title,
 *  looked up once and remembered. */
export async function stagedLyrics(
  row: StagedUpload,
): Promise<{ plain: string | null; synced: string | null; checked: boolean }> {
  const key = lyricsKey(row.artist, row.title);
  if (row.lyricsChecked && row.lyricsFor === key) {
    return { plain: row.lyricsPlain, synced: row.lyricsSynced, checked: true };
  }
  const r = await fetchLyrics(row.artist, row.title, row.album, row.duration);
  if (r.checked) {
    await prisma.stagedUpload
      .update({
        where: { id: row.id },
        data: { lyricsPlain: r.plain, lyricsSynced: r.synced, lyricsChecked: true, lyricsFor: key },
      })
      .catch(() => {}); // removed meanwhile
  }
  return r;
}

/** Remove a staged song: its row, its file and its preview cover. */
export async function discardStaged(row: Pick<StagedUpload, "id" | "path" | "coverPath">) {
  await prisma.stagedUpload.deleteMany({ where: { id: row.id } });
  await rm(row.path);
  if (row.coverPath) await rm(stagedCoverFile(row));
}

const committing = new Set<string>(); // staged ids being added right now

/** Add one staged song to the library with the metadata the user settled on. */
export async function commitStaged(row: StagedUpload, isAdmin: boolean): Promise<CommitOutcome> {
  if (committing.has(row.id)) return { status: "failed", reason: "Already being added" };
  committing.add(row.id);
  try {
    return await commit(row, isAdmin);
  } catch (e) {
    console.error(`[upload] could not add ${row.originalName}:`, (e as Error).message);
    return { status: "failed" };
  } finally {
    committing.delete(row.id);
  }
}

async function commit(row: StagedUpload, isAdmin: boolean): Promise<CommitOutcome> {
  const like = (trackId: string) =>
    row.liked
      ? prisma.favorite
          .upsert({
            where: { userId_trackId: { userId: row.userId, trackId } },
            create: { userId: row.userId, trackId },
            update: {},
          })
          .catch(() => {})
      : Promise.resolve();

  if (!(await exists(row.path))) {
    await discardStaged(row);
    return { status: "failed", reason: "This upload expired. Please upload the file again." };
  }

  // The library may have gained this song since it was staged.
  const dup =
    (await prisma.track.findFirst({ where: { contentHash: row.contentHash }, select: { id: true } })) ??
    (await findSameSong(row.title, row.artist, row.album));
  if (dup) {
    await like(dup.id);
    await discardStaged(row);
    return { status: "duplicate", trackId: dup.id };
  }

  const artistId = await findOrCreateArtist(row.artist);
  const albumId = await findOrCreateAlbum(row.album, artistId, row.year ?? undefined);

  // Move the file into the library, then record it. If the record can't be
  // written, move the file back so the staged row still points at something.
  const dest = uniqueUploadPath(row.originalName);
  await fs.rename(row.path, dest);
  let trackId: string;
  const lyricsKnown = row.lyricsChecked && row.lyricsFor === lyricsKey(row.artist, row.title);
  try {
    const created = await prisma.track.create({
      data: {
        title: row.title,
        path: dest,
        duration: row.duration,
        trackNo: row.trackNo,
        discNo: row.discNo,
        genre: row.genre,
        format: row.format,
        bitrate: row.bitrate,
        size: row.size,
        contentHash: row.contentHash,
        albumId,
        artistId,
        uploaderId: row.userId,
        ...(lyricsKnown
          ? { lyricsPlain: row.lyricsPlain, lyricsSynced: row.lyricsSynced, lyricsChecked: true }
          : {}),
      },
      select: { id: true },
    });
    trackId = created.id;
  } catch (e) {
    await fs.rename(dest, row.path).catch(() => {});
    throw e;
  }

  await applyCover(row, albumId, trackId, isAdmin).catch((e) =>
    console.warn(`[upload] cover not applied for ${row.originalName}:`, (e as Error).message),
  );
  await like(trackId);

  // Background work, same as any other ingest.
  if (lyricsKnown) void translateAndStore(trackId).catch(() => {});
  else void fetchAndStoreLyrics(trackId).catch(() => {});
  queueAutotag(trackId);
  queueLoudness(trackId);

  await prisma.stagedUpload.deleteMany({ where: { id: row.id } });
  if (row.coverPath) await rm(stagedCoverFile(row));
  return { status: "added", trackId };
}

/** Give the album the staged cover when it has none, or when the user picked
 *  one and may restyle the album (see mayReplaceAlbumCover). */
async function applyCover(row: StagedUpload, albumId: string, trackId: string, isAdmin: boolean) {
  const src = stagedCoverFile(row);
  if (!src || !(await exists(src))) return;
  const album = await prisma.album.findUnique({
    where: { id: albumId },
    select: { coverPath: true, tracks: { where: { id: { not: trackId } }, select: { uploaderId: true } } },
  });
  if (!album) return;
  if (
    album.coverPath &&
    !mayReplaceAlbumCover({
      coverCustom: row.coverCustom,
      isAdmin,
      userId: row.userId,
      albumUploaderIds: album.tracks.map((t) => t.uploaderId),
    })
  ) {
    return;
  }
  const rel = path.join("covers", `${albumId}${path.extname(src) || ".jpg"}`);
  await fs.mkdir(path.join(env.dataPath, "covers"), { recursive: true });
  await fs.copyFile(src, path.join(env.dataPath, rel));
  if (album.coverPath && album.coverPath !== rel) await removeCoverFile(album.coverPath);
  await prisma.album.update({ where: { id: albumId }, data: { coverPath: rel } });
}

/** Delete staged songs nobody touched for STAGED_TTL_MS, plus files in the
 *  staging folders that no row points at (crashes, deleted users). */
export async function sweepStaged(now = Date.now()): Promise<void> {
  const cutoff = new Date(now - STAGED_TTL_MS);
  const stale = await prisma.stagedUpload.findMany({
    where: { updatedAt: { lt: cutoff } },
    select: { id: true, path: true, coverPath: true },
  });
  for (const r of stale) if (!committing.has(r.id)) await discardStaged(r);

  const live = await prisma.stagedUpload.findMany({ select: { path: true, coverPath: true } });
  const keep = new Set<string>();
  for (const r of live) {
    keep.add(path.resolve(r.path));
    const c = stagedCoverFile(r);
    if (c) keep.add(c);
  }
  for (const dir of [stagingDir(), path.join(env.dataPath, COVER_DIR)]) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue; // not created yet
    }
    for (const name of names) {
      const p = path.resolve(dir, name);
      if (keep.has(p)) continue;
      try {
        if ((await fs.stat(p)).mtimeMs < cutoff.getTime()) await fs.rm(p, { force: true });
      } catch {
        /* raced with a commit or discard */
      }
    }
  }
}

export function startStagedSweep(): void {
  const run = () =>
    sweepStaged().catch((e) => console.warn("[upload] staged sweep failed:", (e as Error).message));
  void run();
  setInterval(run, 60 * 60_000).unref();
}
