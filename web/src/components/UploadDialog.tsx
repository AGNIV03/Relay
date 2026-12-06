"use client";

import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { FileText, Heart, ImagePlus, Music, TriangleAlert, Upload, X } from "lucide-react";
import { stagedCoverUrl } from "@/lib/api";
import { fmtTime } from "@/lib/format";
import {
  isUploadable,
  problemsOf,
  stagedApi,
  stageFile,
  UPLOAD_ACCEPT,
  type StagedItem,
  type StagedLyrics,
  type UploadProblem,
} from "@/lib/staged";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type Draft = { title: string; artist: string; album: string };
const draftOf = (i: StagedItem): Draft => ({ title: i.title, artist: i.artist, album: i.album });

interface Progress {
  done: number; // files finished
  total: number; // files in this batch
  name: string; // file being sent
  fraction: number; // 0..1 of all bytes in the batch
  checking: boolean; // bytes sent, server is checking the file
}

/**
 * The upload box: pick or drop audio files, watch them upload, then review each
 * song (edit title/artist/album/cover, preview lyrics, like, or remove) before
 * adding it to the library. Songs left here are removed after 24 hours.
 */
export function UploadDialog({
  initialFiles,
  onClose,
  onAdded,
}: {
  /** Files dropped on the page that opened the box. */
  initialFiles?: File[];
  onClose: () => void;
  /** Called after songs joined the library (`liked`: at least one was liked). */
  onAdded: (added: number, liked: boolean) => void;
}) {
  const [items, setItems] = useState<StagedItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [problems, setProblems] = useState<UploadProblem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [lyrics, setLyrics] = useState<Record<string, StagedLyrics | "loading" | "error">>({});
  const [openLyrics, setOpenLyrics] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const coverInput = useRef<HTMLInputElement>(null);
  const coverFor = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const queueRef = useRef<File[]>([]);
  const runningRef = useRef(false);
  const aliveRef = useRef(true);
  const dragDepth = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  const putItem = useCallback((item: StagedItem) => {
    setItems((list) => list.map((x) => (x.id === item.id ? item : x)));
  }, []);

  const addItems = useCallback((added: StagedItem[]) => {
    if (added.length === 0) return;
    setItems((list) => {
      const have = new Set(list.map((x) => x.id));
      return [...list, ...added.filter((x) => !have.has(x.id))];
    });
    setDrafts((d) => {
      const n = { ...d };
      for (const it of added) n[it.id] ??= draftOf(it);
      return n;
    });
  }, []);

  // Send queued files one at a time, so the bar tracks real progress and the
  // server checks (decode + hash) never pile up.
  const pump = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    let done = 0;
    let doneBytes = 0;
    try {
      while (queueRef.current.length > 0 && !ctrl.signal.aborted) {
        const file = queueRef.current[0];
        const totalBytes =
          doneBytes + queueRef.current.reduce((n, f) => n + Math.max(1, f.size), 0);
        const total = done + queueRef.current.length;
        const report = (f: number) => {
          if (!aliveRef.current) return;
          setProgress({
            done,
            total,
            name: file.name,
            fraction: (doneBytes + f * Math.max(1, file.size)) / totalBytes,
            checking: f >= 1,
          });
        };
        report(0);
        try {
          const r = await stageFile(file, report, ctrl.signal);
          if (!aliveRef.current) return;
          addItems(r.staged);
          const bad = problemsOf(r);
          if (bad.length) setProblems((p) => [...p, ...bad]);
        } catch (e) {
          if (ctrl.signal.aborted) break;
          if (!aliveRef.current) return;
          setProblems((p) => [
            ...p,
            { name: file.name, reason: e instanceof Error ? e.message : "Upload failed" },
          ]);
        }
        queueRef.current.shift();
        done += 1;
        doneBytes += Math.max(1, file.size);
      }
    } finally {
      runningRef.current = false;
      abortRef.current = null;
      if (aliveRef.current) setProgress(null);
    }
  }, [addItems]);

  const enqueue = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      setError(null);
      const ok: File[] = [];
      const bad: UploadProblem[] = [];
      for (const f of files) {
        if (isUploadable(f.name)) ok.push(f);
        else bad.push({ name: f.name, reason: "Unsupported file type" });
      }
      if (bad.length) setProblems((p) => [...p, ...bad]);
      queueRef.current.push(...ok);
      void pump();
    },
    [pump],
  );

  // Songs already waiting from an earlier visit, then anything dropped on the page.
  useEffect(() => {
    aliveRef.current = true;
    stagedApi
      .list()
      .then((list) => aliveRef.current && addItems(list))
      .catch(() => aliveRef.current && setError("Couldn't load your waiting uploads."))
      .finally(() => {
        if (!aliveRef.current) return;
        setLoading(false);
        if (initialFiles?.length) enqueue(initialFiles);
      });
    return () => {
      aliveRef.current = false;
      queueRef.current = [];
      abortRef.current?.abort();
    };
    // Runs once per open: initialFiles is the batch that opened the box.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Focus the box on open; give focus back to the opener on close.
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const id = requestAnimationFrame(() => panelRef.current?.focus());
    return () => {
      cancelAnimationFrame(id);
      prev?.focus?.();
    };
  }, []);

  const uploading = progress !== null;

  function close() {
    if (adding) return;
    if (
      uploading &&
      !window.confirm("Files are still uploading. Close and cancel the rest?")
    ) {
      return;
    }
    onClose();
  }

  // Escape closes; Tab stays inside. Keys never reach the player shortcuts.
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "Tab" || !panelRef.current) return;
    const nodes = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => el.offsetParent !== null,
    );
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !panelRef.current.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !panelRef.current.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  }

  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes("Files");
  function onDragEnter(e: DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }
  function onDragLeave(e: DragEvent) {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }
  function onDrop(e: DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    enqueue(Array.from(e.dataTransfer.files));
  }

  /** Save a row's edited fields, if they differ from what the server has. */
  const saveDraft = useCallback(
    async (id: string): Promise<boolean> => {
      const item = itemsRef.current.find((x) => x.id === id);
      const d = draftsRef.current[id];
      if (!item || !d) return true;
      const title = d.title.trim();
      const artist = d.artist.trim();
      const album = d.album.trim();
      if (!title || !artist) {
        // Required: put back what the server has rather than save a blank.
        setDrafts((all) => ({
          ...all,
          [id]: { title: title || item.title, artist: artist || item.artist, album: d.album },
        }));
      }
      const body: Partial<Draft> = {};
      if (title && title !== item.title) body.title = title;
      if (artist && artist !== item.artist) body.artist = artist;
      if (album !== item.album && !(album === "" && item.album === "Unknown Album")) {
        body.album = album;
      }
      if (Object.keys(body).length === 0) return true;
      try {
        const updated = await stagedApi.edit(id, body);
        if (!aliveRef.current) return true;
        putItem(updated);
        setDrafts((all) => ({ ...all, [id]: draftOf(updated) }));
        if (body.title || body.artist) {
          // The lyrics preview was for the old title or artist.
          setLyrics((l) => {
            const n = { ...l };
            delete n[id];
            return n;
          });
          setOpenLyrics((o) => (o === id ? null : o));
        }
        return true;
      } catch {
        if (aliveRef.current) setError(`Couldn't save the changes to “${item.name}”.`);
        return false;
      }
    },
    [putItem],
  );

  async function toggleLike(item: StagedItem) {
    putItem({ ...item, liked: !item.liked }); // optimistic
    try {
      const updated = await stagedApi.edit(item.id, { liked: !item.liked });
      if (aliveRef.current) putItem(updated);
    } catch {
      if (aliveRef.current) putItem(item);
    }
  }

  async function remove(item: StagedItem) {
    setItems((list) => list.filter((x) => x.id !== item.id));
    try {
      await stagedApi.remove(item.id);
    } catch {
      /* already gone, or swept later */
    }
  }

  async function removeAll() {
    if (!window.confirm(`Remove all ${items.length} songs from the upload box?`)) return;
    const before = items;
    setItems([]);
    try {
      await stagedApi.removeAll();
    } catch {
      if (aliveRef.current) {
        setItems(before);
        setError("Couldn't remove the songs. Please try again.");
      }
    }
  }

  function pickCover(id: string) {
    coverFor.current = id;
    coverInput.current?.click();
  }

  async function onCoverPicked(file: File | undefined) {
    const id = coverFor.current;
    coverFor.current = null;
    if (coverInput.current) coverInput.current.value = "";
    if (!id || !file) return;
    setError(null);
    try {
      const updated = await stagedApi.setCover(id, file);
      if (aliveRef.current) putItem(updated);
    } catch (e) {
      if (aliveRef.current) setError(e instanceof Error ? e.message : "Couldn't use that image");
    }
  }

  async function toggleLyrics(id: string) {
    if (openLyrics === id) return setOpenLyrics(null);
    setOpenLyrics(id);
    const have = lyrics[id];
    if (have && have !== "error") return;
    // Look them up under the title and artist as currently typed.
    setLyrics((l) => ({ ...l, [id]: "loading" }));
    await saveDraft(id);
    try {
      const r = await stagedApi.lyrics(id);
      if (aliveRef.current) setLyrics((l) => ({ ...l, [id]: r }));
    } catch {
      if (aliveRef.current) setLyrics((l) => ({ ...l, [id]: "error" }));
    }
  }

  async function addAll() {
    if (adding || uploading || items.length === 0) return;
    setAdding(true);
    setError(null);
    try {
      // Anything typed but not yet saved (no blur) goes first.
      const saved = await Promise.all(itemsRef.current.map((x) => saveDraft(x.id)));
      if (saved.includes(false)) return;
      const ids = itemsRef.current.map((x) => x.id);
      const anyLiked = itemsRef.current.some((x) => x.liked);
      const r = await stagedApi.commit(ids);
      if (!aliveRef.current) return;
      const failed = r.results.filter((x) => x.status === "failed");
      const dups = r.results.filter((x) => x.status === "duplicate");
      setItems((list) => list.filter((x) => failed.some((f) => f.id === x.id)));
      const notes: UploadProblem[] = [
        ...dups.map((d) => ({ name: d.name, reason: "Already in the library" })),
        ...failed.map((f) => ({ name: f.name, reason: f.reason ?? "Couldn't be added" })),
      ];
      if (notes.length) setProblems((p) => [...p, ...notes]);
      if (r.added > 0 || dups.length > 0) onAdded(r.added, anyLiked);
      if (notes.length === 0) onClose();
    } catch (e) {
      if (aliveRef.current) setError(e instanceof Error ? e.message : "Couldn't add the songs");
    } finally {
      if (aliveRef.current) setAdding(false);
    }
  }

  if (typeof document === "undefined") return null;

  const field =
    "w-full min-w-0 rounded-md border border-transparent bg-transparent px-2 py-1 outline-none transition hover:border-[var(--border)] focus:border-[var(--accent)] focus:bg-[var(--bg)]";
  const pct = progress ? Math.min(100, Math.round(progress.fraction * 100)) : 0;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) close();
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="upload-title"
        tabIndex={-1}
        onDragEnter={onDragEnter}
        onDragOver={(e) => hasFiles(e) && e.preventDefault()}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className="relative flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--panel)] shadow-2xl outline-none"
      >
        <div className="flex items-center gap-3 border-b border-[var(--border)] px-5 py-4">
          <Upload size={18} className="shrink-0 text-[var(--accent)]" />
          <div className="min-w-0 flex-1">
            <h2 id="upload-title" className="font-semibold">
              Upload music
            </h2>
            <p className="text-xs text-[var(--muted)]">
              Uploaded songs are shared with everyone on this server.
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="text-[var(--muted)] hover:text-white"
          >
            <X size={18} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {/* Pick or drop */}
          <div
            className={`rounded-lg border border-dashed px-4 py-6 text-center transition ${
              dragging
                ? "border-[var(--accent)] bg-[var(--accent)]/10"
                : "border-[var(--border)] bg-[var(--panel-2)]/40"
            }`}
          >
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              className="rounded-full bg-[var(--accent)] px-5 py-2 text-sm font-medium text-[var(--accent-ink)] hover:brightness-110"
            >
              Browse files
            </button>
            <div className="mt-2 text-sm text-[var(--muted)]">or drag audio files here</div>
            <div className="mt-1 text-xs text-[var(--muted)]">
              MP3, FLAC, M4A, AAC, OGG, Opus or WAV. Files keep their original quality.
            </div>
          </div>
          <input
            ref={fileInput}
            type="file"
            accept={UPLOAD_ACCEPT}
            multiple
            className="hidden"
            onChange={(e) => {
              enqueue(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <input
            ref={coverInput}
            type="file"
            accept="image/png,image/jpeg"
            className="hidden"
            onChange={(e) => void onCoverPicked(e.target.files?.[0])}
          />

          {/* Upload status */}
          {progress && (
            <div className="mt-4" role="status" aria-live="polite">
              <div className="mb-1 flex items-baseline justify-between gap-3 text-xs text-[var(--muted)]">
                <span className="truncate">
                  {progress.checking ? "Checking" : "Uploading"} {progress.name}
                </span>
                <span className="shrink-0 tabular-nums">
                  {Math.min(progress.done + 1, progress.total)} of {progress.total} · {pct}%
                </span>
              </div>
              <div
                className="h-1.5 w-full overflow-hidden rounded bg-[var(--panel-2)]"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
                aria-label="Upload progress"
              >
                <div
                  className="h-full bg-[var(--accent)] transition-all"
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          )}

          {error && (
            <div className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">
              {error}
            </div>
          )}

          {problems.length > 0 && (
            <div className="mt-4 rounded-lg border border-red-400/40 bg-red-400/10 px-4 py-3 text-sm">
              <div className="mb-1 flex items-center gap-2 font-medium text-red-300">
                <TriangleAlert size={15} className="shrink-0" />
                <span className="flex-1">
                  {problems.length === 1
                    ? "1 file wasn't added"
                    : `${problems.length} files weren't added`}
                </span>
                <button
                  type="button"
                  onClick={() => setProblems([])}
                  aria-label="Dismiss"
                  className="text-[var(--muted)] hover:text-white"
                >
                  <X size={15} />
                </button>
              </div>
              <ul className="max-h-32 space-y-0.5 overflow-y-auto">
                {problems.map((p, i) => (
                  <li key={`${p.name}-${i}`} className="truncate text-[var(--muted)]">
                    <span className="text-[var(--text)]">{p.name}</span>: {p.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Review list */}
          {loading ? (
            <div className="mt-6 text-center text-sm text-[var(--muted)]">Loading…</div>
          ) : items.length === 0 ? (
            !uploading && (
              <div className="mt-6 text-center text-sm text-[var(--muted)]">
                Songs you upload appear here to review before they join the library.
              </div>
            )
          ) : (
            <ul className="mt-5 space-y-3">
              {items.map((item) => {
                const d = drafts[item.id] ?? draftOf(item);
                const setD = (patch: Partial<Draft>) =>
                  setDrafts((all) => ({ ...all, [item.id]: { ...d, ...patch } }));
                const ly = lyrics[item.id];
                const onEnter = (e: KeyboardEvent<HTMLInputElement>) => {
                  if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                };
                return (
                  <li
                    key={item.id}
                    className="rounded-lg border border-[var(--border)] bg-[var(--panel-2)]/50 p-3"
                  >
                    <div className="flex items-start gap-3">
                      <button
                        type="button"
                        onClick={() => pickCover(item.id)}
                        title="Change cover"
                        aria-label={`Change cover for ${item.title}`}
                        className="group relative h-16 w-16 shrink-0 overflow-hidden rounded-md bg-[var(--panel-2)]"
                      >
                        {item.hasCover ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={stagedCoverUrl(item.id, item.coverVersion)}
                            alt=""
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <span className="flex h-full w-full items-center justify-center">
                            <Music size={22} className="text-[var(--muted)]" />
                          </span>
                        )}
                        <span className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100">
                          <ImagePlus size={18} />
                        </span>
                      </button>

                      <div className="min-w-0 flex-1">
                        <input
                          value={d.title}
                          onChange={(e) => setD({ title: e.target.value })}
                          onBlur={() => void saveDraft(item.id)}
                          onKeyDown={onEnter}
                          maxLength={300}
                          aria-label="Title"
                          placeholder="Title"
                          className={`${field} text-sm font-medium`}
                        />
                        <input
                          value={d.artist}
                          onChange={(e) => setD({ artist: e.target.value })}
                          onBlur={() => void saveDraft(item.id)}
                          onKeyDown={onEnter}
                          maxLength={300}
                          aria-label="Artist"
                          placeholder="Artist"
                          className={`${field} text-sm text-[var(--muted)] focus:text-[var(--text)]`}
                        />
                        <input
                          value={d.album === "Unknown Album" ? "" : d.album}
                          onChange={(e) => setD({ album: e.target.value })}
                          onBlur={() => void saveDraft(item.id)}
                          onKeyDown={onEnter}
                          maxLength={300}
                          aria-label="Album"
                          placeholder="Album (optional)"
                          className={`${field} text-sm text-[var(--muted)] focus:text-[var(--text)]`}
                        />
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 px-2 text-xs text-[var(--muted)]">
                          <span className="tabular-nums">{fmtTime(item.duration)}</span>
                          {item.format && <span>{item.format.toUpperCase()}</span>}
                          <span>{(item.size / (1024 * 1024)).toFixed(1)} MB</span>
                          <button
                            type="button"
                            onClick={() => void toggleLyrics(item.id)}
                            aria-expanded={openLyrics === item.id}
                            className="inline-flex items-center gap-1 hover:text-white"
                          >
                            <FileText size={12} />
                            {openLyrics === item.id ? "Hide lyrics" : "Lyrics"}
                          </button>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-col items-center gap-3">
                        <button
                          type="button"
                          onClick={() => void remove(item)}
                          title="Remove"
                          aria-label={`Remove ${item.title}`}
                          className="text-[var(--muted)] hover:text-red-400"
                        >
                          <X size={18} />
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggleLike(item)}
                          title={item.liked ? "Don't add to Liked Songs" : "Add to Liked Songs"}
                          aria-label={`Like ${item.title}`}
                          aria-pressed={item.liked}
                          className={
                            item.liked
                              ? "text-[var(--accent)]"
                              : "text-[var(--muted)] hover:text-white"
                          }
                        >
                          <Heart size={18} fill={item.liked ? "currentColor" : "none"} />
                        </button>
                      </div>
                    </div>

                    {openLyrics === item.id && (
                      <div className="mt-3 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--bg)] px-3 py-2 text-xs leading-relaxed text-[var(--muted)]">
                        {ly === undefined || ly === "loading"
                          ? "Looking for lyrics…"
                          : ly === "error" || !ly.checked
                            ? "Couldn't look up lyrics right now. They'll be fetched after the song is added."
                            : lyricsText(ly) || "No lyrics found for this title and artist."}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] px-5 py-3">
          <div className="mr-auto text-xs text-[var(--muted)]">
            {items.length > 0
              ? "Songs you don't add are removed after 24 hours."
              : "Nothing waiting."}
          </div>
          {items.length > 1 && (
            <button
              type="button"
              onClick={() => void removeAll()}
              disabled={adding}
              className="rounded-md px-3 py-2 text-sm text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-white disabled:opacity-40"
            >
              Remove all
            </button>
          )}
          <button
            type="button"
            onClick={close}
            disabled={adding}
            className="rounded-md px-4 py-2 text-sm text-[var(--muted)] hover:bg-[var(--panel-2)] hover:text-white disabled:opacity-40"
          >
            Close
          </button>
          <button
            type="button"
            onClick={() => void addAll()}
            disabled={adding || uploading || items.length === 0}
            className="rounded-md bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--accent-ink)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {adding
              ? "Adding…"
              : items.length === 0
                ? "Add songs"
                : `Add ${items.length} song${items.length === 1 ? "" : "s"}`}
          </button>
        </div>

        {dragging && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl border-2 border-dashed border-[var(--accent)] bg-black/50 text-sm font-medium">
            Drop to upload
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** Plain text of a lyrics preview (synced lyrics lose their timestamps). */
function lyricsText(l: StagedLyrics): string {
  if (l.synced) {
    return l.synced
      .split("\n")
      .map((line) => line.replace(/\[[^\]]*\]/g, "").trim())
      .filter(Boolean)
      .join("\n");
  }
  return l.plain?.trim() ?? "";
}
