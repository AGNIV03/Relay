// Minimal typed API client with JWT storage + automatic refresh.
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

const ACCESS_KEY = "stream_access";
const REFRESH_KEY = "stream_refresh";
const MEDIA_KEY = "stream_media";
const MEDIA_EXP_KEY = "stream_media_exp";

function storeMedia(token: string | null, expiresAt?: number) {
  try {
    if (token) {
      localStorage.setItem(MEDIA_KEY, token);
      localStorage.setItem(MEDIA_EXP_KEY, String(expiresAt ?? 0));
    } else {
      localStorage.removeItem(MEDIA_KEY);
      localStorage.removeItem(MEDIA_EXP_KEY);
    }
  } catch {
    /* storage unavailable */
  }
}

export const tokens = {
  get access() {
    return typeof window === "undefined" ? null : localStorage.getItem(ACCESS_KEY);
  },
  get refresh() {
    return typeof window === "undefined" ? null : localStorage.getItem(REFRESH_KEY);
  },
  /** Store a fresh session (login / register / password change). A new session
   *  gets its own media token, so the old one is dropped and a new one fetched.
   *  Await this before showing covers or playing: until the media token is
   *  stored, media URLs would have to carry the access token instead. */
  async set(access: string, refresh?: string): Promise<void> {
    storePair(access, refresh);
    storeMedia(null);
    await ensureMediaToken(true);
  },
  clear() {
    localStorage.removeItem(ACCESS_KEY);
    localStorage.removeItem(REFRESH_KEY);
    storeMedia(null);
  },
};

/** Persist a token pair without touching the media token (refresh rotation). */
function storePair(access: string, refresh?: string) {
  localStorage.setItem(ACCESS_KEY, access);
  if (refresh) localStorage.setItem(REFRESH_KEY, refresh);
}

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The session was revoked server-side (password change / "sign out of all
 *  devices" / role change): the tokens are dead for good, so drop them and go to
 *  the login page. The full navigation also stops any playback. */
function onSessionRevoked() {
  tokens.clear();
  if (typeof window !== "undefined" && !["/login", "/register"].includes(window.location.pathname)) {
    window.location.href = "/login";
  }
}

// Refresh tokens rotate: each one works exactly once, and presenting a used one
// revokes the whole session. So refreshes are single-flight: concurrent 401s in
// this tab share one in-flight refresh, and a Web Lock serialises it across tabs
// (same localStorage). `failedAccess` is the access token the failed request
// carried; if the stored one has changed since, someone else already refreshed.
let refreshing: Promise<boolean> | null = null;

function refreshAccessToken(failedAccess?: string | null): Promise<boolean> {
  if (refreshing) return refreshing;
  const run = async (): Promise<boolean> => {
    if (failedAccess !== undefined && tokens.access && tokens.access !== failedAccess) return true;
    const refresh = tokens.refresh;
    if (!refresh) return false;
    let res: Response;
    try {
      res = await fetch(`${API_URL}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: refresh }),
      });
    } catch {
      return false; // network error: keep the tokens, the session may still be fine
    }
    if (res.status === 401) {
      // Another tab may have rotated it while this request was in flight.
      if (tokens.refresh && tokens.refresh !== refresh) return true;
      onSessionRevoked();
      return false;
    }
    if (!res.ok) return false;
    const data = await res.json();
    storePair(data.accessToken, data.refreshToken); // always keep the NEW pair
    return true;
  };
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  refreshing = (locks ? locks.request("relay-auth-refresh", run) : run()).finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function request<T>(path: string, options: RequestInit = {}, retry = true): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const access = tokens.access;
  if (access) headers.set("Authorization", `Bearer ${access}`);

  const res = await fetch(`${API_URL}${path}`, { ...options, headers });

  if (res.status === 401 && retry && (await refreshAccessToken(access))) {
    return request<T>(path, options, false);
  }
  if (!res.ok) {
    let message = res.statusText;
    try {
      message = (await res.json()).error ?? message;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, message);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  /** GET that can be cancelled (used for long-poll loops). */
  getSignal: <T>(path: string, signal: AbortSignal) => request<T>(path, { signal }),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body ? JSON.stringify(body) : undefined }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PUT", body: body ? JSON.stringify(body) : undefined }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PATCH", body: body ? JSON.stringify(body) : undefined }),
  del: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};

// ---- Clock sync (listen-along / Chorus) ----
// Offset of the server clock from ours (serverMs - localMs), estimated NTP-style
// from quick pings to /api/social/time. Null until measured (or on an older
// server without that endpoint) — callers then fall back to the
// server-timestamp-only behaviour.
let clockOffsetMs: number | null = null;
let clockSyncedAt = 0;
let clockSyncing: Promise<void> | null = null;

export const clock = {
  /** Measured server-minus-local offset in ms, or null if not yet synced. */
  get offsetMs() {
    return clockOffsetMs;
  },
  /** Best estimate of the server's clock right now, or null if not yet synced. */
  serverNow(): number | null {
    return clockOffsetMs == null ? null : Date.now() + clockOffsetMs;
  },
};

/** Measure the clock offset: a few pings, keeping the one with the smallest
 *  round trip (least queueing noise); offset = serverNow - midpoint(send, receive).
 *  Cheap and cached for 5 minutes unless `force`. */
export function syncClock(force = false): Promise<void> {
  if (!force && clockOffsetMs != null && Date.now() - clockSyncedAt < 5 * 60 * 1000) {
    return Promise.resolve();
  }
  if (clockSyncing) return clockSyncing; // one measurement at a time
  clockSyncing = (async () => {
    let bestRtt: number | null = null;
    let bestOffset: number | null = null;
    for (let i = 0; i < 4; i++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        const t0 = Date.now();
        const res = await fetch(`${API_URL}/api/social/time`, {
          headers: tokens.access ? { Authorization: `Bearer ${tokens.access}` } : {},
          cache: "no-store",
          signal: ctrl.signal,
        });
        const t3 = Date.now();
        if (!res.ok) return; // older server: no time endpoint
        const serverNow = Number((await res.json()).serverNow);
        if (!Number.isFinite(serverNow)) return;
        const rtt = t3 - t0;
        if (bestRtt == null || rtt < bestRtt) {
          bestRtt = rtt;
          bestOffset = Math.round(serverNow - (t0 + t3) / 2);
        }
      } catch {
        return;
      } finally {
        clearTimeout(timer);
      }
    }
    if (bestOffset != null) {
      clockOffsetMs = bestOffset;
      clockSyncedAt = Date.now();
    }
  })().finally(() => {
    clockSyncing = null;
  });
  return clockSyncing;
}

// ---- Media tokens ----
// A long-lived (7 day), media-only token for `?token=` on stream/cover URLs, so
// the access token never sits in <audio>/<img> URLs (or the history/logs of
// whatever fetches them). Fetched after login/startup and refreshed with < 1 day
// left. Older servers without the endpoint (404) fall back to the access token.
const MEDIA_REFRESH_MS = 24 * 60 * 60 * 1000;
let mediaUnsupported = false;
let mediaFetching: Promise<string | null> | null = null;

function storedMedia(): { token: string; exp: number } | null {
  if (typeof window === "undefined") return null;
  try {
    const token = localStorage.getItem(MEDIA_KEY);
    if (!token) return null;
    return { token, exp: Number(localStorage.getItem(MEDIA_EXP_KEY)) || 0 };
  } catch {
    return null;
  }
}

/** Make sure a fresh media token is stored (single-flight). `force` re-fetches
 *  even if the current one looks valid (e.g. a media URL just failed). Resolves
 *  to the token, or null (signed out / older server / network error). */
export function ensureMediaToken(force = false): Promise<string | null> {
  if (typeof window === "undefined" || mediaUnsupported || !tokens.access) {
    return Promise.resolve(null);
  }
  const cur = storedMedia();
  if (!force && cur && cur.exp - Date.now() > MEDIA_REFRESH_MS) return Promise.resolve(cur.token);
  if (mediaFetching) return mediaFetching;
  mediaFetching = (async () => {
    try {
      const r = await request<{ token: string; expiresAt: string }>("/api/auth/media-token", {
        method: "POST",
      });
      const exp = new Date(r.expiresAt).getTime();
      storeMedia(r.token, Number.isFinite(exp) ? exp : Date.now() + 6 * MEDIA_REFRESH_MS);
      return r.token;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        mediaUnsupported = true; // older server: keep using the access token
        storeMedia(null);
      }
      return storedMedia()?.token ?? null;
    }
  })().finally(() => {
    mediaFetching = null;
  });
  return mediaFetching;
}

/** The token to put in a media URL: the media token while it's valid (kicking off
 *  a background renewal when it's close to expiry), else the access token. */
function mediaQueryToken(): string {
  const cur = storedMedia();
  const now = Date.now();
  if (cur && cur.exp > now) {
    if (cur.exp - now < MEDIA_REFRESH_MS) void ensureMediaToken();
    return cur.token;
  }
  if (!mediaUnsupported && tokens.access) void ensureMediaToken();
  return tokens.access ?? "";
}

/** Build an authenticated media URL for <audio>/<img> (token in query). */
export function streamUrl(trackId: string, opts?: { format?: string; bitrate?: number }) {
  const params = new URLSearchParams({ token: mediaQueryToken() });
  if (opts?.format) params.set("format", opts.format);
  if (opts?.bitrate) params.set("bitrate", String(opts.bitrate));
  return `${API_URL}/api/stream/${trackId}?${params.toString()}`;
}

export function coverUrl(trackId: string) {
  return `${API_URL}/api/stream/${trackId}/cover?token=${encodeURIComponent(mediaQueryToken())}`;
}

/** Playlist cover (auto collage or custom). `v` busts the cache after a change. */
export function playlistCoverUrl(id: string, v?: number | string) {
  const ver = v != null ? `&v=${v}` : "";
  return `${API_URL}/api/playlists/${id}/cover?token=${encodeURIComponent(mediaQueryToken())}${ver}`;
}

/** Upload a custom playlist cover image (multipart). */
export function uploadPlaylistCover(id: string, file: File): Promise<void> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("cover", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_URL}/api/playlists/${id}/cover`);
    const access = tokens.access;
    if (access) xhr.setRequestHeader("Authorization", `Bearer ${access}`);
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error("Cover upload failed"));
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.send(form);
  });
}

/** Preview cover of a song waiting in the upload box. `v` busts the cache. */
export function stagedCoverUrl(id: string, v?: number | string) {
  const ver = v != null ? `&v=${v}` : "";
  return `${API_URL}/api/library/staged/${id}/cover?token=${encodeURIComponent(mediaQueryToken())}${ver}`;
}

export function albumCoverUrl(albumId: string) {
  return `${API_URL}/api/stream/album/${albumId}/cover?token=${encodeURIComponent(mediaQueryToken())}`;
}

/** "Sign out" on this device: ask the server to revoke this session, so a copy
 *  of its refresh token is useless, then forget the tokens. Best-effort: signing
 *  out locally must work even when the server can't be reached. */
export async function signOut(): Promise<void> {
  const refresh = tokens.refresh;
  tokens.clear();
  if (!refresh) return;
  try {
    await fetch(`${API_URL}/api/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: refresh }),
      keepalive: true, // survives the navigation to /login
    });
  } catch {
    /* offline: the tokens are gone from this browser either way */
  }
}

export { ApiError };
