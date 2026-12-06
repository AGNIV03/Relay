// Where uploaded audio lives on disk, shared by the upload routes.
import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";

// Uploadable audio formats — all play natively on web, Android (ExoPlayer) and
// desktop (media_kit). WMA/AIFF are deliberately excluded (poor web/Android support).
export const UPLOAD_EXT = new Set([".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wav"]);

export function isUploadableName(name: string): boolean {
  return UPLOAD_EXT.has(path.extname(name).toLowerCase());
}

/** A file name with path separators and characters Windows forbids replaced. */
export function safeFileName(originalName: string): string {
  const base = path
    .basename(originalName.replace(/\\/g, "/"))
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim();
  // "." / ".." / empty would escape or vanish; dotfiles would be skipped by tools.
  return base.replace(/^\.+/, "_") || "upload";
}

/** Files waiting in the upload box. Scans skip this folder (services/scanner.ts). */
export const STAGING_DIR_NAME = ".staging";
export const stagingDir = () => path.join(env.musicPath, STAGING_DIR_NAME);

/** A fresh, collision-free absolute path under the uploads directory. */
export function uniqueUploadPath(originalName: string): string {
  const dir = path.join(env.musicPath, "uploads");
  fs.mkdirSync(dir, { recursive: true });
  const base = safeFileName(originalName);
  const ext = path.extname(base);
  let name = base;
  let i = 1;
  while (fs.existsSync(path.join(dir, name))) {
    name = `${path.basename(base, ext)} (${i++})${ext}`;
  }
  return path.join(dir, name);
}
