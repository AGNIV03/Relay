// Scrobble forwarding to ListenBrainz, server-side so every client gets it.
// Users connect an account once (routes/scrobbling.ts); afterwards "now playing"
// is sent on POST /library/scrobble and the scrobble itself on
// POST /library/scrobble/complete. Everything here is best-effort: failures are
// logged (never with tokens) and swallowed, and nothing blocks a response.
//
// A user may point this at any server that speaks the ListenBrainz API instead
// of listenbrainz.org (a self-hosted Koito or Maloja, for example). That URL is
// user input the server then requests, so it goes through lib/safeUrl.ts.
import { prisma } from "../lib/prisma.js";
import { guardedRequest, parseBaseUrl, UnsafeUrlError } from "../lib/safeUrl.js";

export const LB_DEFAULT_API = "https://api.listenbrainz.org";
const TIMEOUT_MS = 10_000;
const CLIENT_NAME = "Relay";

/** Thrown when the upstream service can't be reached or answers unexpectedly. */
export class ScrobbleServiceError extends Error {}

export { UnsafeUrlError };

/**
 * Normalise a user-supplied ListenBrainz-compatible API base URL. Returns null
 * for "use listenbrainz.org" (empty input or the official address). A trailing
 * "/1" is dropped, since the API version is appended to every request.
 * Throws UnsafeUrlError for anything that isn't a plain http(s) URL.
 */
export function normaliseListenBrainzUrl(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const u = parseBaseUrl(s);
  u.pathname = u.pathname.replace(/\/1$/, "");
  const out = u.toString().replace(/\/+$/, "");
  return out === LB_DEFAULT_API ? null : out;
}

/** The request URL for `path` on the user's server (or listenbrainz.org). */
function target(base: string | null, path: string): string {
  if (!base) return `${LB_DEFAULT_API}/1/${path}`;
  return `${parseBaseUrl(base).toString().replace(/\/+$/, "")}/1/${path}`;
}

/** Send a request to the user's ListenBrainz server. The URL is user input, so
 *  it goes through guardedRequest: no redirects, and only admins may reach a
 *  private address (a Koito on the same Docker host, say). */
function lbRequest(
  base: string | null,
  path: string,
  token: string,
  allowPrivate: boolean,
  body?: unknown,
) {
  return guardedRequest(target(base, path), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Token ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs: TIMEOUT_MS,
    allowPrivate,
  });
}

export interface TokenCheck {
  valid: boolean;
  /** The account name, when the server reports one. */
  username: string | null;
}

/**
 * Check a token against the server. Some compatible servers don't implement
 * validate-token: a 404 from a custom server is accepted (username unknown).
 */
export async function validateListenBrainzToken(
  token: string,
  base: string | null = null,
  allowPrivate = false,
): Promise<TokenCheck> {
  let res: Awaited<ReturnType<typeof lbRequest>>;
  try {
    res = await lbRequest(base, "validate-token", token, allowPrivate);
  } catch (e) {
    if (e instanceof UnsafeUrlError) throw e;
    throw new ScrobbleServiceError("ListenBrainz unreachable");
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return { valid: false, username: null };
  }
  if (res.status === 404 && base) return { valid: true, username: null };
  if (!res.ok) throw new ScrobbleServiceError(`ListenBrainz HTTP ${res.status}`);
  const j = res.json as { valid?: boolean; user_name?: string } | null;
  if (!j?.valid) return { valid: false, username: null };
  return { valid: true, username: typeof j.user_name === "string" ? j.user_name : null };
}

// Usernames aren't stored (only the token is), so they're looked up once and
// remembered in memory for the status endpoint.
const lbNames = new Map<string, { name: string | null; at: number }>();
const LB_NAME_TTL_MS = 6 * 60 * 60_000;

export function rememberListenBrainzName(userId: string, name: string | null, known = true): void {
  if (!known) lbNames.delete(userId);
  else lbNames.set(userId, { name, at: Date.now() });
}

/** Cached ListenBrainz username for a connected user (null if unknown/unreachable). */
export async function listenBrainzName(
  userId: string,
  token: string,
  base: string | null,
  allowPrivate: boolean,
): Promise<string | null> {
  const hit = lbNames.get(userId);
  if (hit && Date.now() - hit.at < LB_NAME_TTL_MS) return hit.name;
  try {
    const { username } = await validateListenBrainzToken(token, base, allowPrivate);
    lbNames.set(userId, { name: username, at: Date.now() });
    return username;
  } catch {
    // Unreachable: don't hammer it from every status call.
    lbNames.set(userId, { name: hit?.name ?? null, at: Date.now() - LB_NAME_TTL_MS + 5 * 60_000 });
    return hit?.name ?? null;
  }
}

// Why the server is refusing a connected user's listens, for the status
// endpoint (in memory: it is found again on the next play after a restart).
const lbProblems = new Map<string, string>();

/** The reason a connected user's listens are being refused, or null. */
export function listenBrainzProblem(userId: string): string | null {
  return lbProblems.get(userId) ?? null;
}

export function clearListenBrainzProblem(userId: string): void {
  lbProblems.delete(userId);
}

/** A message for the user from a refused submit-listens response. The upstream
 *  text comes from a server the user chose, so it is never passed through. */
export function submitProblem(body: unknown): string {
  const text = String((body as { error?: unknown } | null)?.error ?? "").toLowerCase();
  if (text.includes("verified email") || text.includes("verify your email")) {
    return "ListenBrainz is refusing your listens because the account's email address is not verified. Verify it at metabrainz.org/profile and your plays will start to arrive.";
  }
  return "The scrobbling server is refusing your listens. Check the account on that server.";
}

export interface TrackInfo {
  title: string;
  artist: string;
  album: string | null;
  duration: number; // seconds
  mbRecordingId: string | null;
}

/** The submit-listens request body for a "playing now" (listenedAt null) or a
 *  completed listen. Exported for tests. */
export function listenPayload(t: TrackInfo, listenedAt: Date | null) {
  const additional_info: Record<string, unknown> = {
    media_player: CLIENT_NAME,
    submission_client: CLIENT_NAME,
  };
  if (t.duration > 0) additional_info.duration_ms = Math.round(t.duration * 1000);
  if (t.mbRecordingId) additional_info.recording_mbid = t.mbRecordingId;
  const track_metadata: Record<string, unknown> = {
    artist_name: t.artist,
    track_name: t.title,
    additional_info,
  };
  if (t.album) track_metadata.release_name = t.album;
  return listenedAt
    ? {
        listen_type: "single",
        payload: [{ listened_at: Math.floor(listenedAt.getTime() / 1000), track_metadata }],
      }
    : { listen_type: "playing_now", payload: [{ track_metadata }] };
}

async function submitListenBrainz(
  userId: string,
  token: string,
  base: string | null,
  allowPrivate: boolean,
  t: TrackInfo,
  listenedAt: Date | null,
): Promise<void> {
  const res = await lbRequest(base, "submit-listens", token, allowPrivate, listenPayload(t, listenedAt));
  if (res.status === 401) {
    // A 401 here is not always a dead token: listenbrainz.org also answers 401
    // when the account's email address is not verified. Ask the server whether
    // the token itself is still good before disconnecting anyone.
    const check = await validateListenBrainzToken(token, base, allowPrivate).catch(() => null);
    if (check && !check.valid) {
      // Token revoked on the server: disconnect so the UI shows it.
      await prisma.user
        .updateMany({ where: { id: userId, listenBrainzToken: token }, data: { listenBrainzToken: null } })
        .catch(() => {});
      rememberListenBrainzName(userId, null, false);
      lbProblems.delete(userId);
      throw new Error("token rejected (disconnected)");
    }
    lbProblems.set(userId, submitProblem(res.json));
    throw new Error("listen refused (HTTP 401, token still valid)");
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  lbProblems.delete(userId);
}

// ---- Forwarding ----------------------------------------------------------------------

async function forward(userId: string, trackId: string, startedAt: Date | null): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { listenBrainzToken: true, listenBrainzUrl: true, role: true },
  });
  const token = user?.listenBrainzToken;
  if (!user || !token) return;
  const track = await prisma.track.findUnique({
    where: { id: trackId },
    select: {
      title: true,
      duration: true,
      mbRecordingId: true,
      artist: { select: { name: true } },
      album: { select: { title: true } },
    },
  });
  if (!track) return;
  const album = track.album?.title?.trim();
  const info: TrackInfo = {
    title: track.title,
    artist: track.artist?.name ?? "Unknown Artist",
    album: album && album.toLowerCase() !== "unknown album" ? album : null,
    duration: track.duration || 0,
    mbRecordingId: track.mbRecordingId || null,
  };
  // ListenBrainz ignores listens of tracks under 30 seconds.
  if (startedAt && info.duration > 0 && info.duration < 30) return;
  const kind = startedAt ? "scrobble" : "now playing";
  await submitListenBrainz(
    userId,
    token,
    user.listenBrainzUrl,
    user.role === "ADMIN",
    info,
    startedAt,
  ).catch((e) =>
    console.warn(`[scrobble] ListenBrainz ${kind} failed for user ${userId}:`, (e as Error).message),
  );
}

/** Fire-and-forget "now playing" to the user's connected service. */
export function forwardNowPlaying(userId: string, trackId: string): void {
  forward(userId, trackId, null).catch((e) =>
    console.warn("[scrobble] now playing failed:", (e as Error).message),
  );
}

/** Fire-and-forget scrobble (a completed listen that started at `startedAt`). */
export function forwardScrobble(userId: string, trackId: string, startedAt: Date): void {
  forward(userId, trackId, startedAt).catch((e) =>
    console.warn("[scrobble] scrobble failed:", (e as Error).message),
  );
}
