// Client for the upload box (server: routes/staged.ts). Files are uploaded and
// checked first ("staged"); they join the library only when the user adds them.
import { API_URL, api, tokens } from "@/lib/api";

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
  coverVersion: number;
  lyricsChecked: boolean;
  hasLyrics: boolean;
}

/** A file that didn't make it into the upload box, and why. */
export interface UploadProblem {
  name: string;
  reason: string;
}

export interface StageResult {
  staged: StagedItem[];
  duplicateNames: string[];
  failedNames: string[];
  rejected: UploadProblem[];
}

export interface CommitResult {
  added: number;
  duplicates: number;
  failed: number;
  results: {
    id: string;
    name: string;
    status: "added" | "duplicate" | "failed";
    reason?: string;
    trackId?: string;
  }[];
}

export interface StagedLyrics {
  plain: string | null;
  synced: string | null;
  checked: boolean;
}

export const UPLOAD_EXTENSIONS = [".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wav"];
export const UPLOAD_ACCEPT = `${UPLOAD_EXTENSIONS.join(",")},audio/*`;

export function isUploadable(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && UPLOAD_EXTENSIONS.includes(name.slice(dot).toLowerCase());
}

/** Every reason a stage response gives for files it didn't accept. */
export function problemsOf(r: StageResult): UploadProblem[] {
  const out: UploadProblem[] = [...r.rejected];
  const seen = new Set(out.map((p) => p.name));
  for (const name of r.duplicateNames) out.push({ name, reason: "Already in the library" });
  for (const name of r.failedNames) {
    if (!seen.has(name)) out.push({ name, reason: "Couldn't be processed" });
  }
  return out;
}

/** Files at or above this size go up in chunks (Cloudflare caps one request
 *  body at about 100 MB). */
export const CHUNK_THRESHOLD = 90 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024 * 1024;

const auth = (): Record<string, string> =>
  tokens.access ? { Authorization: `Bearer ${tokens.access}` } : {};

async function errorOf(res: Response, fallback: string): Promise<Error> {
  try {
    return new Error((await res.json()).error ?? fallback);
  } catch {
    return new Error(fallback);
  }
}

function stageSmall(
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<StageResult> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("files", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_URL}/api/library/staged`);
    for (const [k, v] of Object.entries(auth())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new Error("Unexpected answer from the server"));
        }
        return;
      }
      let msg = xhr.status === 413 ? "That file is too large" : `Upload failed (${xhr.status})`;
      try {
        msg = JSON.parse(xhr.responseText).error ?? msg;
      } catch {
        /* keep the fallback */
      }
      reject(new Error(msg));
    };
    xhr.onerror = () => reject(new Error("Connection lost during upload"));
    xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(form);
  });
}

async function stageChunked(
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<StageResult> {
  const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const total = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  for (let i = 0; i < total; i++) {
    const start = i * CHUNK_SIZE;
    const blob = file.slice(start, Math.min(start + CHUNK_SIZE, file.size));
    const res = await fetch(`${API_URL}/api/library/upload/chunk?uploadId=${uploadId}&index=${i}`, {
      method: "POST",
      headers: auth(),
      body: blob,
      signal,
    });
    if (!res.ok) throw await errorOf(res, `Upload failed (part ${i + 1} of ${total})`);
    onProgress((i + 1) / total);
  }
  const res = await fetch(`${API_URL}/api/library/staged/finalize`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth() },
    body: JSON.stringify({ uploadId, filename: file.name, size: file.size }),
    signal,
  });
  if (!res.ok) throw await errorOf(res, "Upload failed");
  return res.json();
}

/** Upload one file into the upload box. `onProgress` gets 0..1 of the bytes
 *  sent; the server then checks the file before this resolves. */
export function stageFile(
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<StageResult> {
  return file.size >= CHUNK_THRESHOLD
    ? stageChunked(file, onProgress, signal)
    : stageSmall(file, onProgress, signal);
}

function uploadCover(id: string, image: File): Promise<StagedItem> {
  const form = new FormData();
  form.append("cover", image);
  return fetch(`${API_URL}/api/library/staged/${encodeURIComponent(id)}/cover`, {
    method: "POST",
    headers: auth(),
    body: form,
  }).then(async (res) => {
    if (!res.ok) throw await errorOf(res, "Couldn't use that image");
    return res.json();
  });
}

export const stagedApi = {
  list: () => api.get<StagedItem[]>("/api/library/staged"),
  edit: (
    id: string,
    body: Partial<Pick<StagedItem, "title" | "artist" | "album" | "year" | "liked">>,
  ) => api.patch<StagedItem>(`/api/library/staged/${encodeURIComponent(id)}`, body),
  setCover: uploadCover,
  lyrics: (id: string) =>
    api.get<StagedLyrics>(`/api/library/staged/${encodeURIComponent(id)}/lyrics`),
  remove: (id: string) => api.del<void>(`/api/library/staged/${encodeURIComponent(id)}`),
  removeAll: () => api.del<void>("/api/library/staged"),
  commit: (ids?: string[]) =>
    api.post<CommitResult>("/api/library/staged/commit", ids ? { ids } : {}),
};
