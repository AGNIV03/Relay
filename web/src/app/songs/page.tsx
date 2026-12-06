"use client";

import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { Search, Upload, RefreshCw, Play, Music, X, Shuffle } from "lucide-react";
import { api, coverUrl } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { usePlayer } from "@/context/PlayerContext";
import { useLiked } from "@/context/LikedContext";
import { fmtTime, fmtDateAdded } from "@/lib/format";
import type { Track } from "@/lib/types";
import { AddToPlaylist } from "@/components/AddToPlaylist";
import { LikeButton } from "@/components/LikeButton";
import { BulkBar } from "@/components/BulkBar";
import { UploadDialog } from "@/components/UploadDialog";
import { SortMenu } from "@/components/SortMenu";
import { pickSort, seededShuffle, type SortState } from "@/lib/trackSort";

type SongOrder = "random" | "title" | "artist" | "album" | "added";
const SONG_SORTS: { key: SongOrder; label: string }[] = [
  { key: "random", label: "Shuffle" },
  { key: "title", label: "Title" },
  { key: "artist", label: "Artist" },
  { key: "album", label: "Album" },
  { key: "added", label: "Date added" },
];

export default function SongsPage() {
  const { user } = useAuth();
  const player = usePlayer();
  const liked = useLiked();
  const isAdmin = user?.role === "ADMIN";
  const [loaded, setLoaded] = useState<Track[]>([]); // as returned by the server
  // Songs default to a random order. A per-visit seed keeps it stable across
  // re-renders/reloads; picking "Shuffle" in the sort menu reshuffles.
  const [sort, setSort] = useState<SortState<SongOrder>>({ order: "random", asc: true });
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 2 ** 32));
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // The upload box: null = closed, otherwise the files dropped on the page.
  const [uploadFiles, setUploadFiles] = useState<File[] | null>(null);
  const [pageDrag, setPageDrag] = useState(false);
  const dragDepth = useRef(0);
  const loadSeq = useRef(0);
  const [toast, setToast] = useState<string | null>(null);
  const [imgErr, setImgErr] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // The displayed (and played) order.
  const tracks = useMemo(() => {
    if (sort.order === "random") return seededShuffle(loaded, seed);
    const key = (t: Track): string => {
      switch (sort.order) {
        case "title":
          return t.title.toLowerCase();
        case "artist":
          return (t.artist?.name ?? "").toLowerCase();
        case "album":
          return (t.album?.title ?? "").toLowerCase();
        default:
          return t.createdAt ?? "";
      }
    };
    const l = [...loaded].sort((a, b) => {
      const x = key(a);
      const y = key(b);
      return x < y ? -1 : x > y ? 1 : 0;
    });
    return sort.asc ? l : l.reverse();
  }, [loaded, sort, seed]);

  function onPickSort(o: SongOrder) {
    if (o === "random") {
      setSort({ order: "random", asc: true });
      setSeed(Math.floor(Math.random() * 2 ** 32)); // re-randomize
    } else {
      setSort((s) => pickSort(s, o));
    }
  }

  const toggleSel = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const clearSel = () => setSelected(new Set());
  const allVisibleSelected = tracks.length > 0 && tracks.every((t) => selected.has(t.id));
  const toggleAll = () =>
    setSelected((s) => (tracks.every((t) => s.has(t.id)) ? new Set() : new Set(tracks.map((t) => t.id))));
  // Drop selections that no longer exist after a reload/search.
  useEffect(() => {
    setSelected((s) => {
      if (s.size === 0) return s;
      const ids = new Set(tracks.map((t) => t.id));
      const n = new Set([...s].filter((id) => ids.has(id)));
      return n.size === s.size ? s : n;
    });
  }, [tracks]);

  const load = useCallback(async (query: string) => {
    // Only the newest request may update the list: a slow answer for an older
    // search must not replace the results of what is typed now.
    const seq = ++loadSeq.current;
    const params = new URLSearchParams({ limit: "500" });
    if (query.trim()) params.set("q", query.trim());
    try {
      const res = await api.get<{ tracks: Track[]; total: number }>(
        `/api/library/tracks?${params.toString()}`,
      );
      if (seq !== loadSeq.current) return;
      setLoaded(res.tracks);
      setTotal(res.total);
      setLoadError(false);
    } catch {
      if (seq !== loadSeq.current) return;
      setLoadError(true);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  // Initial load, then a debounced reload as the search text changes.
  const firstLoad = useRef(true);
  useEffect(() => {
    if (firstLoad.current) {
      firstLoad.current = false;
      void load(q);
      return;
    }
    const t = setTimeout(() => void load(q), 250);
    return () => clearTimeout(t);
  }, [q, load]);

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  }

  async function refresh() {
    if (!isAdmin) return load(q);
    setScanning(true);
    try {
      await api.post("/api/admin/scan");
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const s = await api.get<{ scanning: boolean }>("/api/admin/scan");
        if (!s.scanning) break;
      }
      await load(q);
      showToast("Library rescanned");
    } finally {
      setScanning(false);
    }
  }

  function onUploaded(added: number, anyLiked: boolean) {
    if (added > 0) showToast(`Added ${added} song${added === 1 ? "" : "s"}`);
    if (anyLiked) liked.refresh();
    setQ("");
    void load("");
  }

  // Dropping audio files anywhere on the page opens the upload box with them.
  const dragHasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  return (
    <div
      className="relative"
      onDragEnter={(e) => {
        if (uploadFiles || !dragHasFiles(e)) return;
        e.preventDefault();
        dragDepth.current += 1;
        setPageDrag(true);
      }}
      onDragOver={(e) => {
        if (!uploadFiles && dragHasFiles(e)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (uploadFiles || !dragHasFiles(e)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setPageDrag(false);
      }}
      onDrop={(e) => {
        if (uploadFiles || !dragHasFiles(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setPageDrag(false);
        setUploadFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Songs</h1>
          <p className="text-sm text-[var(--muted)]">{total} songs · original quality, lossless</p>
        </div>
        <div className="flex items-center gap-2">
          {tracks.length > 0 && (
            <>
              <button
                // With shuffle on, a whole-list Play randomizes the first song too.
                onClick={() => player.playQueue(tracks, 0, { anchorStart: false })}
                className="flex items-center gap-2 rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--accent-ink)] hover:brightness-110"
              >
                <Play size={16} /> Play all
              </button>
              <button
                onClick={() => player.shuffleAndPlay(tracks)}
                title="Shuffle play"
                className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--panel)] px-4 py-2 text-sm font-medium hover:bg-[var(--panel-2)]"
              >
                <Shuffle size={16} /> Shuffle
              </button>
            </>
          )}
          <button
            onClick={() => setUploadFiles([])}
            title="Upload music. Songs are shared with everyone on this server"
            className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--panel)] px-4 py-2 text-sm font-medium hover:bg-[var(--panel-2)]"
          >
            <Upload size={16} />
            Upload
          </button>
          <button
            onClick={refresh}
            disabled={scanning}
            title={isAdmin ? "Scan library for new files" : "Refresh"}
            className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--panel)] px-4 py-2 text-sm font-medium hover:bg-[var(--panel-2)] disabled:opacity-50"
          >
            <RefreshCw size={16} className={scanning ? "animate-spin" : ""} />
            {scanning ? "Scanning…" : "Refresh"}
          </button>
        </div>
      </div>

      {/* Search bar + sort */}
      <div className="mb-4 flex items-center gap-3">
        <div className="relative max-w-xl flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted)]" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search songs, artists, albums…"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--panel)] py-2 pl-9 pr-9 outline-none focus:border-[var(--accent)]"
          />
          {q && (
            <button
              onClick={() => setQ("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--muted)] hover:text-white"
            >
              <X size={16} />
            </button>
          )}
        </div>
        <SortMenu
          options={SONG_SORTS}
          order={sort.order}
          asc={sort.asc}
          onPick={onPickSort}
          shuffleKey="random"
          align="left"
        />
      </div>

      {selected.size > 0 && (
        <BulkBar ids={[...selected]} onClear={clearSel} onChanged={() => load(q)} />
      )}

      {tracks.length > 0 && selected.size === 0 && (
        <p className="mb-2 text-xs italic text-[var(--muted)]">
          Click and hold or right click to select multiple tracks
        </p>
      )}

      {loading ? (
        <div className="text-[var(--muted)]">Loading…</div>
      ) : loadError && tracks.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-8 text-center text-[var(--muted)]">
          Couldn&apos;t load your songs.{" "}
          <button onClick={() => void load(q)} className="text-[var(--accent)] hover:underline">
            Try again
          </button>
        </div>
      ) : tracks.length === 0 ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--panel)] p-8 text-center text-[var(--muted)]">
          {q ? `No songs matching “${q}”.` : "No songs yet. Use Upload to add music."}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-[var(--border)]">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-[var(--muted)]">
              <tr className="border-b border-[var(--border)]">
                <th className="w-8 px-2 py-2 text-center">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleAll}
                    className="cursor-pointer accent-[var(--accent)]"
                    title="Select all"
                  />
                </th>
                <th className="w-10 px-3 py-2 text-center">#</th>
                <th className="px-3 py-2">Title</th>
                <th className="hidden px-3 py-2 md:table-cell">Album</th>
                <th className="hidden px-3 py-2 lg:table-cell">Uploaded by</th>
                <th className="hidden px-3 py-2 lg:table-cell">Added</th>
                <th className="w-20 px-3 py-2"></th>
                <th className="w-16 px-3 py-2 text-right">⏱</th>
              </tr>
            </thead>
            <tbody>
              {tracks.map((t, i) => {
                const isCurrent = player.current?.id === t.id;
                return (
                  <tr
                    key={t.id}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      toggleSel(t.id);
                    }}
                    className={`group border-b border-[var(--border)]/50 hover:bg-[var(--panel-2)] ${
                      selected.has(t.id) ? "bg-[var(--panel-2)]" : isCurrent ? "bg-[var(--panel-2)]" : ""
                    }`}
                  >
                    <td className="px-2 py-2 text-center">
                      <input
                        type="checkbox"
                        checked={selected.has(t.id)}
                        onChange={() => toggleSel(t.id)}
                        className="cursor-pointer accent-[var(--accent)]"
                      />
                    </td>
                    <td
                      className="cursor-pointer px-3 py-2 text-center text-[var(--muted)]"
                      onClick={() => player.playQueue(tracks, i)}
                    >
                      <span className="group-hover:hidden">
                        {isCurrent && player.playing ? (
                          <Music size={14} className="mx-auto text-[var(--accent)]" />
                        ) : (
                          i + 1
                        )}
                      </span>
                      <Play size={14} className="mx-auto hidden group-hover:block" />
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-3">
                        <div
                          className="h-10 w-10 shrink-0 cursor-pointer overflow-hidden rounded bg-[var(--panel-2)]"
                          onClick={() => player.playQueue(tracks, i)}
                        >
                          {!imgErr.has(t.id) ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={coverUrl(t.id)}
                              alt=""
                              className="h-full w-full object-cover"
                              onError={() => setImgErr((s) => new Set(s).add(t.id))}
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center">
                              <Music size={16} className="text-[var(--muted)]" />
                            </div>
                          )}
                        </div>
                        <div className="min-w-0">
                          <div
                            className={`cursor-pointer truncate font-medium ${isCurrent ? "text-[var(--accent)]" : ""}`}
                            onClick={() => player.playQueue(tracks, i)}
                          >
                            {t.title}
                          </div>
                          <div className="truncate text-xs text-[var(--muted)]">{t.artist?.name}</div>
                        </div>
                      </div>
                    </td>
                    <td className="hidden px-3 py-2 text-[var(--muted)] md:table-cell">
                      {t.album?.title}
                    </td>
                    <td className="hidden px-3 py-2 text-[var(--muted)] lg:table-cell">
                      {t.uploader?.username ?? "—"}
                    </td>
                    <td className="hidden px-3 py-2 text-[var(--muted)] lg:table-cell">
                      {fmtDateAdded(t.createdAt)}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center justify-center gap-3">
                        <LikeButton trackId={t.id} />
                        <AddToPlaylist trackId={t.id} track={t} onDeleted={() => load(q)} onEdited={() => load(q)} />
                      </div>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-[var(--muted)]">
                      {fmtTime(t.duration)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {pageDrag && !uploadFiles && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center border-4 border-dashed border-[var(--accent)] bg-black/60 text-lg font-medium">
          Drop to upload
        </div>
      )}

      {uploadFiles && (
        <UploadDialog
          initialFiles={uploadFiles}
          onClose={() => setUploadFiles(null)}
          onAdded={onUploaded}
        />
      )}

      {toast && (
        <div className="fixed bottom-24 left-1/2 z-40 -translate-x-1/2 rounded-lg border border-[var(--border)] bg-[var(--panel-2)] px-4 py-2 text-sm shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
}
