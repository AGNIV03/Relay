"use client";

import { useEffect, useState } from "react";
import { ExternalLink, LifeBuoy, Radio, SlidersHorizontal } from "lucide-react";
import { scrobblingApi } from "@/lib/api2";
import type { ScrobblingStatus } from "@/lib/types2";
import { APP_VERSION } from "@/lib/version";
import { loadPlaybackSettings, savePlaybackSetting, type PlaybackSettings } from "@/lib/prefs2";

export default function SettingsPage() {
  return (
    <div className="mx-auto max-w-lg">
      <h1 className="mb-6 text-2xl font-bold">Settings</h1>
      <PlaybackSection />
      <ScrobblingSection />
      <AboutSection />
    </div>
  );
}

// ---------------------------------------------------------------- playback ----

function PlaybackSection() {
  // localStorage is client-only: start from defaults, load after mount.
  const [s, setS] = useState<PlaybackSettings>({ autoplay: true, normalize: true, fadeSeconds: 0 });
  useEffect(() => setS(loadPlaybackSettings()), []);

  function set<K extends keyof PlaybackSettings>(key: K, value: PlaybackSettings[K]) {
    setS((prev) => ({ ...prev, [key]: value }));
    savePlaybackSetting(key, value);
  }

  return (
    <section className="mb-6 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-5">
      <h2 className="mb-4 flex items-center gap-2 font-semibold">
        <SlidersHorizontal size={18} /> Playback
      </h2>
      <ToggleRow
        label="Autoplay"
        hint="When the queue ends, keep playing similar songs."
        on={s.autoplay}
        onChange={(v) => set("autoplay", v)}
      />
      <ToggleRow
        label="Normalize volume"
        hint="Play every song at a similar loudness."
        on={s.normalize}
        onChange={(v) => set("normalize", v)}
      />
      <div className="pt-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium">Crossfade</div>
            <div className="text-xs text-[var(--muted)]">Blend the end of a song into the next.</div>
          </div>
          <div className="w-14 text-right text-sm tabular-nums text-[var(--muted)]">
            {s.fadeSeconds === 0 ? "Off" : `${s.fadeSeconds}s`}
          </div>
        </div>
        <input
          type="range"
          min={0}
          max={12}
          step={1}
          value={s.fadeSeconds}
          onChange={(e) => set("fadeSeconds", Number(e.target.value))}
          className="mt-3 w-full"
          aria-label="Crossfade seconds"
        />
      </div>
    </section>
  );
}

function ToggleRow({
  label,
  hint,
  on,
  onChange,
}: {
  label: string;
  hint: string;
  on: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-[var(--border)]/60 py-3 first-of-type:pt-0">
      <div>
        <div className="text-sm font-medium">{label}</div>
        <div className="text-xs text-[var(--muted)]">{hint}</div>
      </div>
      <Switch on={on} onChange={onChange} label={label} />
    </div>
  );
}

function Switch({
  on,
  onChange,
  label,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
        on ? "bg-[var(--accent)]" : "bg-[var(--panel-2)]"
      }`}
    >
      <span
        className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${
          on ? "left-[18px]" : "left-0.5"
        }`}
      />
    </button>
  );
}

// -------------------------------------------------------------- scrobbling ----

function ScrobblingSection() {
  const [status, setStatus] = useState<ScrobblingStatus | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [token, setToken] = useState("");
  const [custom, setCustom] = useState(false); // use your own compatible server
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    scrobblingApi
      .status()
      .then(setStatus)
      .catch(() => setLoadErr(true));
  }, []);

  async function connect(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !token.trim() || (custom && !url.trim())) return;
    setBusy(true);
    setErr(null);
    try {
      setStatus(await scrobblingApi.connectListenBrainz(token.trim(), custom ? url.trim() : undefined));
      setToken("");
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Couldn't connect");
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setErr(null);
    try {
      setStatus(await scrobblingApi.disconnectListenBrainz());
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Couldn't disconnect");
    } finally {
      setBusy(false);
    }
  }

  const btn = "rounded-lg px-4 py-1.5 text-sm font-medium transition disabled:opacity-50";
  const primary = `${btn} bg-[var(--accent)] text-[var(--accent-ink)] hover:brightness-110`;
  const secondary = `${btn} border border-[var(--border)] hover:bg-[var(--panel-2)]`;
  const field =
    "min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-sm outline-none focus:border-[var(--accent)]";
  const lb = status?.listenbrainz;

  return (
    <section className="mb-6 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-5">
      <h2 className="mb-1 flex items-center gap-2 font-semibold">
        <Radio size={18} /> Scrobbling
      </h2>
      <p className="mb-4 text-xs text-[var(--muted)]">
        Keep a history of what you listen to on Relay in your ListenBrainz profile. It&apos;s free.
      </p>

      {loadErr && !status && (
        <div className="text-sm text-[var(--muted)]">Scrobbling isn&apos;t available on this server.</div>
      )}
      {!loadErr && !status && <div className="text-sm text-[var(--muted)]">Loading…</div>}

      {lb && (
        <div>
          <div className="mb-2 flex items-center justify-between gap-3">
            <div className="text-sm font-medium">ListenBrainz</div>
            {lb.connected && (
              <span className="truncate text-xs text-emerald-400">
                Connected{lb.username ? ` as ${lb.username}` : ""}
                {lb.url ? ` on ${hostOf(lb.url)}` : ""}
              </span>
            )}
          </div>
          {lb.connected && lb.problem && (
            <p role="alert" className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              {lb.problem}
            </p>
          )}
          {lb.connected ? (
            <button onClick={disconnect} disabled={busy} className={secondary}>
              Disconnect
            </button>
          ) : (
            <form onSubmit={connect}>
              <div className="flex gap-2">
                <input
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="User token"
                  aria-label="ListenBrainz user token"
                  spellCheck={false}
                  autoComplete="off"
                  className={field}
                />
                <button
                  type="submit"
                  disabled={busy || !token.trim() || (custom && !url.trim())}
                  className={primary}
                >
                  {busy ? "Connecting…" : "Connect"}
                </button>
              </div>
              <a
                href="https://listenbrainz.org/settings/"
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-xs text-[var(--muted)] hover:text-white"
              >
                Find your token in ListenBrainz settings <ExternalLink size={11} />
              </a>
              <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-[var(--muted)]">
                <input
                  type="checkbox"
                  checked={custom}
                  onChange={(e) => setCustom(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
                Use my own ListenBrainz-compatible server (Koito, Maloja and similar)
              </label>
              {custom && (
                <input
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://your-server.example/apis/listenbrainz"
                  aria-label="ListenBrainz-compatible server address"
                  spellCheck={false}
                  autoComplete="off"
                  inputMode="url"
                  className={`${field} mt-2 w-full`}
                />
              )}
            </form>
          )}
          {err && <div className="mt-2 text-sm text-red-400">{err}</div>}
        </div>
      )}
    </section>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// ------------------------------------------------------------ help + about ----

const REPO = "https://github.com/AGNIV03/Relay";

function AboutSection() {
  const link = "flex items-center justify-between gap-3 py-2.5 text-sm hover:text-white";
  const rows: [string, string, string][] = [
    ["Set up or fix a server", "Install guide and troubleshooting", `${REPO}#readme`],
    ["Report a problem", "Tell us what went wrong or suggest a feature", `${REPO}/issues`],
    ["Security", "How to report a vulnerability privately", `${REPO}/blob/main/SECURITY.md`],
    ["Open-source licenses", "Software Relay is built with", `${REPO}/blob/main/THIRD_PARTY_NOTICES.md`],
    ["Source code", "Relay is free software (AGPL-3.0)", REPO],
  ];
  return (
    <section className="mb-6 rounded-xl border border-[var(--border)] bg-[var(--panel)] p-5">
      <h2 className="mb-1 flex items-center gap-2 font-semibold">
        <LifeBuoy size={18} /> Help and about
      </h2>
      <p className="mb-3 text-xs text-[var(--muted)]">
        Relay plays music from a server you or someone you know runs. Your library, playlists and
        listening history stay on that server. Relay has no ads, no analytics and no tracking. The
        server only contacts outside services to look up lyrics and, if you turn them on, for
        scrobbling and playlist import.
      </p>
      <div className="divide-y divide-[var(--border)]/60">
        {rows.map(([title, hint, href]) => (
          <a key={title} href={href} target="_blank" rel="noopener noreferrer" className={link}>
            <span>
              <span className="block font-medium">{title}</span>
              <span className="block text-xs text-[var(--muted)]">{hint}</span>
            </span>
            <ExternalLink size={14} className="shrink-0 text-[var(--muted)]" />
          </a>
        ))}
      </div>
      <div className="mt-3 text-xs text-[var(--muted)]">Relay web {APP_VERSION}</div>
    </section>
  );
}
