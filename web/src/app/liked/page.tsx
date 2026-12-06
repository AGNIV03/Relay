"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { PlaylistView } from "@/components/PlaylistView";
import { LoadError } from "@/components/LoadError";
import { useLiked } from "@/context/LikedContext";
import type { Playlist } from "@/lib/types";

export default function LikedPage() {
  const [playlist, setPlaylist] = useState<Playlist | null>(null);
  const { version } = useLiked();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    api
      .get<Playlist>("/api/library/liked")
      .then((p) => {
        if (!active) return;
        setPlaylist(p);
        setFailed(false);
      })
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [version, attempt]);

  if (!playlist && failed) {
    return <LoadError what="your liked songs" onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} />;
  }
  if (!playlist) return <div className="text-[var(--muted)]">Loading…</div>;

  const rows = (playlist.tracks ?? []).map((pt) => ({ track: pt.track, addedAt: pt.addedAt }));

  return <PlaylistView name="Liked Songs" kind="Playlist" liked rows={rows} />;
}
