import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAuth } from "../middleware/auth.js";
import {
  LB_DEFAULT_API,
  listenBrainzName,
  listenBrainzProblem,
  normaliseListenBrainzUrl,
  rememberListenBrainzName,
  clearListenBrainzProblem,
  validateListenBrainzToken,
  ScrobbleServiceError,
  UnsafeUrlError,
} from "../services/scrobble.js";

const router = Router();
router.use(requireAuth);

/** The status object every endpoint here returns. */
async function status(userId: string, isAdmin: boolean) {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: { listenBrainzToken: true, listenBrainzUrl: true },
  });
  const lb = u?.listenBrainzToken ?? null;
  const url = u?.listenBrainzUrl ?? null;
  return {
    listenbrainz: {
      connected: !!lb,
      username: lb ? await listenBrainzName(userId, lb, url, isAdmin) : null,
      // null = listenbrainz.org; otherwise the user's own compatible server.
      url: lb ? url : null,
      defaultUrl: LB_DEFAULT_API,
      // Set while the server refuses this user's listens (unverified email ...).
      problem: lb ? listenBrainzProblem(userId) : null,
    },
    // Last.fm support was removed (its API keys became paid in December 2026).
    // The stub keeps app builds that still read this field hiding the option.
    lastfm: { connected: false, username: null, available: false },
  };
}

/** GET /api/scrobbling -> { listenbrainz: {connected, username, url, defaultUrl, problem} } */
router.get("/", async (req, res) => {
  res.json(await status(req.user!.id, req.user!.role === "ADMIN"));
});

/** POST /api/scrobbling/listenbrainz { token, url? } — validate + connect. `url`
 *  is the API base of a ListenBrainz-compatible server (omit for listenbrainz.org). */
router.post("/listenbrainz", async (req, res) => {
  const parsed = z
    .object({
      token: z.string().trim().min(1).max(200),
      url: z.string().trim().max(300).nullish(),
    })
    .safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid ListenBrainz token" });
  const isAdmin = req.user!.role === "ADMIN";
  let url: string | null;
  let check: Awaited<ReturnType<typeof validateListenBrainzToken>>;
  try {
    url = normaliseListenBrainzUrl(parsed.data.url);
    check = await validateListenBrainzToken(parsed.data.token, url, isAdmin);
  } catch (e) {
    if (e instanceof UnsafeUrlError) return res.status(400).json({ error: e.message });
    if (!(e instanceof ScrobbleServiceError)) throw e;
    console.warn("[scrobbling] ListenBrainz validation failed:", e.message);
    return res
      .status(502)
      .json({ error: "Couldn't reach the ListenBrainz server. Please try again later." });
  }
  if (!check.valid) return res.status(400).json({ error: "Invalid ListenBrainz token" });
  await prisma.user.update({
    where: { id: req.user!.id },
    data: { listenBrainzToken: parsed.data.token, listenBrainzUrl: url },
  });
  rememberListenBrainzName(req.user!.id, check.username);
  clearListenBrainzProblem(req.user!.id);
  res.json(await status(req.user!.id, isAdmin));
});

/** DELETE /api/scrobbling/listenbrainz — disconnect. */
router.delete("/listenbrainz", async (req, res) => {
  await prisma.user.update({
    where: { id: req.user!.id },
    data: { listenBrainzToken: null, listenBrainzUrl: null },
  });
  rememberListenBrainzName(req.user!.id, null, false);
  clearListenBrainzProblem(req.user!.id);
  res.json(await status(req.user!.id, req.user!.role === "ADMIN"));
});

export default router;
