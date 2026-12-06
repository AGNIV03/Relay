import { Router } from "express";
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { signAccessToken, signMediaToken, verifyToken } from "../lib/jwt.js";
import { requireAuth, invalidateAuthCache } from "../middleware/auth.js";
import {
  issueRefreshToken,
  rotateRefreshToken,
  revokeAllRefreshTokens,
  revokeSession,
  RefreshRejectedError,
} from "../lib/refreshTokens.js";
import { clientIpKey, ipLimiter, userLimiter } from "../lib/rateLimit.js";
import { findUsableInvite, normalizeInviteCode, consumeInvite, InviteError } from "../lib/invites.js";

const router = Router();

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

// Compared against when the username doesn't exist, so a miss costs the same
// bcrypt time as a wrong password and response timing doesn't reveal which
// usernames are valid. Same cost factor (12) as real hashes.
const DUMMY_HASH = bcrypt.hashSync(randomBytes(16).toString("hex"), 12);

// ---- Per-username failed-login backoff -------------------------------------
// The IP rate limiter (index.ts) can be dodged by spreading guesses over many
// IPs, so failures are also counted per *username* (existing or not — keyed the
// same either way so a lockout doesn't reveal whether the account exists). After
// FREE_ATTEMPTS consecutive failures each further attempt must wait 30s, 60s,
// 120s… capped at 15 min. A successful login resets the counter. In-memory.
const FREE_ATTEMPTS = 5;
const BASE_LOCK_MS = 30_000;
const MAX_LOCK_MS = 15 * 60_000;
const FAIL_MAX_ENTRIES = 10_000;
const FAIL_FORGET_MS = 24 * 60 * 60_000; // forget a counter a day after its last failure
const failures = new Map<string, { count: number; last: number; lockedUntil: number }>();

// Two counters per failed login. The strict one is per username AND client IP,
// so someone guessing from one place is slowed after FREE_ATTEMPTS, without
// being able to lock the real owner (on another IP) out of their account. The
// loose one is per username across all IPs (GLOBAL_FREE_ATTEMPTS), which still
// stops a guess spread over many addresses.
const GLOBAL_FREE_ATTEMPTS = 30;
const failKey = (username: string) => username.trim().toLowerCase();
const failKeys = (username: string, ip: string): [string, number][] => [
  [`${failKey(username)}|${ip}`, FREE_ATTEMPTS],
  [failKey(username), GLOBAL_FREE_ATTEMPTS],
];

// Attempts whose password check is still running, per key: without this, a
// burst of parallel guesses would all pass the lock check before any failed.
const inFlight = new Map<string, number>();

function lockedOut(key: string, free: number): boolean {
  const f = failures.get(key);
  if (f && f.lockedUntil > Date.now()) return true;
  return (f?.count ?? 0) + (inFlight.get(key) ?? 0) >= free + 5;
}

function recordFailure(key: string, free: number) {
  const now = Date.now();
  if (!failures.has(key) && failures.size >= FAIL_MAX_ENTRIES) {
    for (const [k, v] of failures) if (now - v.last > FAIL_FORGET_MS) failures.delete(k);
    // Still full → evict the oldest entries (Map iterates in insertion order).
    for (const k of failures.keys()) {
      if (failures.size < FAIL_MAX_ENTRIES) break;
      failures.delete(k);
    }
  }
  const prev = failures.get(key);
  const count = prev && now - prev.last <= FAIL_FORGET_MS ? prev.count + 1 : 1;
  const lockedUntil =
    count >= free ? now + Math.min(BASE_LOCK_MS * 2 ** Math.min(count - free, 10), MAX_LOCK_MS) : 0;
  failures.delete(key); // re-insert so insertion order tracks recency
  failures.set(key, { count, last: now, lockedUntil });
}

/** The token pair + user shape returned by /login, /register and /change-password.
 *  Starts a new refresh-token family. */
async function sessionFor(user: { id: string; username: string; role: "ADMIN" | "USER"; tokenVersion: number }) {
  return {
    accessToken: signAccessToken(user.id, user.role, user.tokenVersion),
    refreshToken: await issueRefreshToken(user),
    user: { id: user.id, username: user.username, role: user.role },
  };
}

// Generous per-user / per-IP caps (Cloudflare is the edge limiter).
const changePasswordLimiter = userLimiter(15 * 60_000, 20);
const mediaTokenLimiter = userLimiter(60 * 60_000, 60);
const registerLimiter = ipLimiter(60 * 60_000, 10);
const inviteCheckLimiter = ipLimiter(15 * 60_000, 30);

router.post("/login", async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input" });
  const { username, password } = parsed.data;

  const keys = failKeys(username, clientIpKey(req));
  if (keys.some(([k, free]) => lockedOut(k, free))) {
    return res.status(429).json({ error: "Too many failed attempts. Please try again later." });
  }

  for (const [k] of keys) inFlight.set(k, (inFlight.get(k) ?? 0) + 1);
  let user: Awaited<ReturnType<typeof prisma.user.findUnique>>;
  let ok: boolean;
  try {
    user = await prisma.user.findUnique({ where: { username } });
    // Always run exactly one bcrypt compare (dummy hash for unknown users).
    ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  } finally {
    for (const [k] of keys) {
      const n = (inFlight.get(k) ?? 1) - 1;
      if (n <= 0) inFlight.delete(k);
      else inFlight.set(k, n);
    }
  }
  if (!user || !ok) {
    for (const [k, free] of keys) recordFailure(k, free);
    return res.status(401).json({ error: "Invalid username or password" });
  }

  // A correct password clears this client's counter, not the account-wide one
  // (an attacker elsewhere shouldn't get a fresh start each time the owner logs in).
  failures.delete(keys[0][0]);
  res.json(await sessionFor(user));
});

/** POST /api/auth/refresh { refreshToken } -> { accessToken, refreshToken }
 *  Rotates: the presented token is consumed and a new one returned (clients must
 *  store it). Reusing a consumed token revokes its whole family (see
 *  lib/refreshTokens.ts). */
router.post("/refresh", async (req, res) => {
  const token = z.object({ refreshToken: z.string() }).safeParse(req.body);
  if (!token.success) return res.status(400).json({ error: "Invalid input" });
  let payload;
  try {
    payload = verifyToken(token.data.refreshToken);
  } catch {
    return res.status(401).json({ error: "Invalid or expired refresh token" });
  }
  if (payload.type !== "refresh") return res.status(401).json({ error: "Invalid token type" });
  const user = await prisma.user.findUnique({ where: { id: payload.sub } });
  if (!user) return res.status(401).json({ error: "User no longer exists" });
  try {
    const refreshToken = await rotateRefreshToken(payload, token.data.refreshToken, user);
    res.json({ accessToken: signAccessToken(user.id, user.role, user.tokenVersion), refreshToken });
  } catch (e) {
    if (!(e instanceof RefreshRejectedError)) throw e;
    return res.status(401).json({ error: "Invalid or expired refresh token" });
  }
});

/** POST /api/auth/change-password { currentPassword, newPassword }
 *  Revokes every other session (bumps tokenVersion) and returns a fresh token
 *  pair for the caller: { ok, accessToken, refreshToken, user }. */
router.post("/change-password", requireAuth, changePasswordLimiter, async (req, res) => {
  const parsed = z
    .object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(10).max(200),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "New password must be at least 10 characters" });
  }
  const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
  if (!user) return res.status(404).json({ error: "Not found" });
  if (!(await bcrypt.compare(parsed.data.currentPassword, user.passwordHash))) {
    // 403, not 401: a 401 makes clients think their token expired and refresh.
    return res.status(403).json({ error: "Current password is incorrect" });
  }
  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash, tokenVersion: { increment: 1 } },
  });
  invalidateAuthCache(user.id);
  await revokeAllRefreshTokens(user.id);
  res.json({ ok: true, ...(await sessionFor(updated)) });
});

/** POST /api/auth/logout { refreshToken } — "sign out" on this device: revokes
 *  the session that refresh token belongs to, so a copy of it is useless. The
 *  refresh token is the credential (the access token may already have expired).
 *  Always 204: there is nothing useful to tell a caller with a bad token. */
router.post("/logout", async (req, res) => {
  const parsed = z.object({ refreshToken: z.string().min(1).max(4000) }).safeParse(req.body);
  if (parsed.success) {
    try {
      const payload = verifyToken(parsed.data.refreshToken);
      if (payload.type === "refresh") await revokeSession(payload.jti, payload.sub);
    } catch {
      /* expired or forged: nothing to revoke */
    }
  }
  res.status(204).end();
});

/** POST /api/auth/logout-all — "sign out of all devices": revokes every token
 *  this user holds, including the caller's. */
router.post("/logout-all", requireAuth, async (req, res) => {
  await prisma.user.update({
    where: { id: req.user!.id },
    data: { tokenVersion: { increment: 1 } },
  });
  invalidateAuthCache(req.user!.id);
  await revokeAllRefreshTokens(req.user!.id);
  res.status(204).end();
});

/** POST /api/auth/media-token -> { token, expiresAt }
 *  A 7-day token accepted ONLY as `?token=` on the stream/cover routes, so the
 *  access token never has to appear in a URL. Revoked with the user's other
 *  tokens (it carries tokenVersion). */
router.post("/media-token", requireAuth, mediaTokenLimiter, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { id: true, role: true, tokenVersion: true },
  });
  if (!user) return res.status(401).json({ error: "Invalid or expired token" });
  const { token, expiresAt } = signMediaToken(user.id, user.role, user.tokenVersion);
  res.json({ token, expiresAt: expiresAt.toISOString() });
});

// ---- Invite-based registration ---------------------------------------------

/** GET /api/auth/invite/:code -> { valid, role? } — check a code without using it. */
router.get("/invite/:code", inviteCheckLimiter, async (req, res) => {
  const invite = await findUsableInvite(normalizeInviteCode(String(req.params.code)));
  res.json(invite ? { valid: true, role: invite.role } : { valid: false });
});

export const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;
const registerSchema = z.object({
  code: z.string().min(1).max(64),
  username: z.string().trim().regex(USERNAME_RE),
  password: z.string().min(10).max(200),
});

/** POST /api/auth/register { code, username, password } -> { accessToken, refreshToken, user }
 *  Creates an account with the role the invite grants and uses up one of its uses. */
router.post("/register", registerLimiter, async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error:
        "Username must be 3-32 characters (letters, numbers, _ . -) and the password at least 10 characters",
    });
  }
  const { username, password } = parsed.data;
  const code = normalizeInviteCode(parsed.data.code);
  const BAD_CODE = "This invite code is invalid or has expired";
  if (!(await findUsableInvite(code))) return res.status(400).json({ error: BAD_CODE });
  // Case-insensitive so "Admin" can't impersonate "admin".
  const taken = await prisma.user.findFirst({
    where: { username: { equals: username, mode: "insensitive" } },
    select: { id: true },
  });
  if (taken) return res.status(400).json({ error: "Username already taken" });

  const passwordHash = await bcrypt.hash(password, 12);
  try {
    const user = await prisma.$transaction(async (tx) => {
      const role = await consumeInvite(tx, code); // throws InviteError if no longer usable
      return tx.user.create({ data: { username, passwordHash, role } });
    });
    res.json(await sessionFor(user));
  } catch (e) {
    if (e instanceof InviteError) return res.status(400).json({ error: BAD_CODE });
    if ((e as { code?: string }).code === "P2002") {
      return res.status(400).json({ error: "Username already taken" });
    }
    throw e;
  }
});

router.get("/me", requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: {
      id: true,
      username: true,
      role: true,
      createdAt: true,
      shareActivity: true,
      allowListenAlong: true,
    },
  });
  if (!user) return res.status(404).json({ error: "Not found" });
  res.json(user);
});

export default router;
