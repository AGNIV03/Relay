// The upload box (see services/stagedUploads.ts): upload → review → add.
// Mounted at /api/library/staged. Every row is private to its uploader.
import { Router } from "express";
import { z } from "zod";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { requireAuth, requireMediaAuth } from "../middleware/auth.js";
import { isUploadableName, stagingDir } from "../lib/uploadPaths.js";
import { recordRejection } from "../services/ingestLog.js";
import { ImageRejectedError } from "../services/playlistCover.js";
import {
  commitStaged,
  discardStaged,
  setStagedCover,
  stagedCoverFile,
  stagedLyrics,
  stageFile,
  toItem,
  type CommitOutcome,
  type StageOutcome,
} from "../services/stagedUploads.js";
import { claimChunkedUpload } from "./library.js";

const router = Router();

/** GET /api/library/staged/:id/cover — preview cover (loaded by <img>, so it
 *  takes a media token like the other cover routes). Registered before requireAuth. */
router.get("/:id/cover", requireMediaAuth, async (req, res) => {
  const row = await prisma.stagedUpload.findFirst({
    where: { id: String(req.params.id), userId: req.user!.id },
    select: { coverPath: true },
  });
  const file = row && stagedCoverFile(row);
  if (!file || !fs.existsSync(file)) return res.status(404).end();
  res.setHeader("Cache-Control", "private, no-cache");
  res.sendFile(file);
});

router.use(requireAuth);

const audioUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(stagingDir(), { recursive: true });
      cb(null, stagingDir());
    },
    // Random name: the original is only ever metadata until the song is added.
    filename: (_req, file, cb) =>
      cb(null, `${randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
  defParamCharset: "utf8", // file names arrive as UTF-8, not latin1
  fileFilter: (req, file, cb) => {
    const ok = isUploadableName(file.originalname);
    if (!ok) {
      recordRejection(file.originalname, "Unsupported file type", "upload", req.user?.id);
      (req.res!.locals.refused ??= [] as string[]).push(file.originalname);
    }
    cb(null, ok);
  },
});

const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith("image/")),
});

type Staged = { name: string } & StageOutcome;

function stageResponse(results: Staged[]) {
  return {
    staged: results.flatMap((r) => (r.status === "staged" ? [r.item] : [])),
    duplicateNames: results.filter((r) => r.status === "duplicate").map((r) => r.name),
    failedNames: results.filter((r) => r.status === "failed").map((r) => r.name),
    rejected: results.flatMap((r) =>
      r.status === "failed" && r.reason ? [{ name: r.name, reason: r.reason }] : [],
    ),
  };
}

/** The caller's own staged row, or null. */
function own(id: string, userId: string) {
  return prisma.stagedUpload.findFirst({ where: { id, userId } });
}

/** GET /api/library/staged — songs waiting in the caller's upload box. */
router.get("/", async (req, res) => {
  const rows = await prisma.stagedUpload.findMany({
    where: { userId: req.user!.id },
    orderBy: { createdAt: "asc" },
  });
  res.json(rows.map(toItem));
});

/** POST /api/library/staged (multipart "files") — check + stage audio files. */
router.post("/", audioUpload.array("files", 20), async (req, res) => {
  const files = (req.files as Express.Multer.File[]) ?? [];
  const refused = ((res.locals.refused as string[] | undefined) ?? []).map(
    (name): Staged => ({ name, status: "failed", reason: "Unsupported file type" }),
  );
  if (files.length === 0 && refused.length === 0) {
    return res.status(400).json({ error: "No audio files uploaded" });
  }
  const results: Staged[] = [...refused];
  for (const f of files) {
    results.push({ name: f.originalname, ...(await stageFile(f.path, req.user!.id, f.originalname)) });
  }
  res.status(201).json(stageResponse(results));
});

/** POST /api/library/staged/finalize { uploadId, filename } — stage a file sent
 *  through POST /api/library/upload/chunk. */
router.post("/finalize", async (req, res) => {
  const parsed = z
    .object({
      uploadId: z.string(),
      filename: z.string().min(1).max(255),
      size: z.number().int().nonnegative().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });
  const name = path.basename(parsed.data.filename.replace(/\\/g, "/"));
  const claim = claimChunkedUpload(req.user!.id, parsed.data.uploadId, parsed.data.size);
  if ("error" in claim) return res.status(claim.status).json({ error: claim.error });
  if (!isUploadableName(name)) {
    fs.rmSync(claim.tmp, { force: true });
    recordRejection(name, "Unsupported file type", "upload", req.user!.id);
    return res.status(201).json(
      stageResponse([{ name, status: "failed", reason: "Unsupported file type" }]),
    );
  }
  fs.mkdirSync(stagingDir(), { recursive: true });
  const dest = path.join(stagingDir(), `${randomUUID()}${path.extname(name).toLowerCase()}`);
  fs.renameSync(claim.tmp, dest);
  res.status(201).json(stageResponse([{ name, ...(await stageFile(dest, req.user!.id, name)) }]));
});

/** POST /api/library/staged/commit { ids? } — add staged songs to the library
 *  (all of the caller's when `ids` is omitted). */
router.post("/commit", async (req, res) => {
  const parsed = z
    .object({ ids: z.array(z.string()).min(1).max(500).optional() })
    .safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });
  const rows = await prisma.stagedUpload.findMany({
    where: { userId: req.user!.id, ...(parsed.data.ids ? { id: { in: parsed.data.ids } } : {}) },
    orderBy: { createdAt: "asc" },
  });
  const isAdmin = req.user!.role === "ADMIN";
  const results: ({ id: string; name: string } & CommitOutcome)[] = [];
  for (const row of rows) {
    results.push({ id: row.id, name: row.originalName, ...(await commitStaged(row, isAdmin)) });
  }
  const names = (s: CommitOutcome["status"]) =>
    results.filter((r) => r.status === s).map((r) => r.name);
  res.json({
    added: names("added").length,
    duplicates: names("duplicate").length,
    failed: names("failed").length,
    addedNames: names("added"),
    duplicateNames: names("duplicate"),
    failedNames: names("failed"),
    results,
  });
});

/** DELETE /api/library/staged — empty the caller's upload box. */
router.delete("/", async (req, res) => {
  const rows = await prisma.stagedUpload.findMany({
    where: { userId: req.user!.id },
    select: { id: true, path: true, coverPath: true },
  });
  for (const row of rows) await discardStaged(row);
  res.status(204).end();
});

/** GET /api/library/staged/:id/lyrics -> { plain, synced, checked } — the lyrics
 *  this song would get, for the preview. */
router.get("/:id/lyrics", async (req, res) => {
  const row = await own(String(req.params.id), req.user!.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(await stagedLyrics(row));
});

const editSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  artist: z.string().trim().min(1).max(300).optional(),
  album: z.string().trim().max(300).optional(),
  year: z.number().int().min(0).max(3000).nullable().optional(),
  liked: z.boolean().optional(),
});

/** PATCH /api/library/staged/:id { title?, artist?, album?, year?, liked? } */
router.patch("/:id", async (req, res) => {
  const parsed = editSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });
  const row = await own(String(req.params.id), req.user!.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  const b = parsed.data;
  const updated = await prisma.stagedUpload.update({
    where: { id: row.id },
    data: {
      ...(b.title !== undefined ? { title: b.title } : {}),
      ...(b.artist !== undefined ? { artist: b.artist } : {}),
      ...(b.album !== undefined ? { album: b.album || "Unknown Album" } : {}),
      ...(b.year !== undefined ? { year: b.year } : {}),
      ...(b.liked !== undefined ? { liked: b.liked } : {}),
    },
  });
  res.json(toItem(updated));
});

/** POST /api/library/staged/:id/cover (multipart "cover") — pick a cover image. */
router.post("/:id/cover", coverUpload.single("cover"), async (req, res) => {
  const row = await own(String(req.params.id), req.user!.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  if (!req.file) return res.status(400).json({ error: "No image uploaded" });
  try {
    res.json(toItem(await setStagedCover(row, req.file.buffer)));
  } catch (e) {
    const msg = e instanceof ImageRejectedError ? e.message : "Could not process image";
    res.status(400).json({ error: msg });
  }
});

/** DELETE /api/library/staged/:id — remove one song from the upload box. */
router.delete("/:id", async (req, res) => {
  const row = await own(String(req.params.id), req.user!.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  await discardStaged(row);
  res.status(204).end();
});

export default router;
