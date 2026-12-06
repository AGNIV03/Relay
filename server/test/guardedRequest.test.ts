import "./helpers/env.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { guardedRequest, UnsafeUrlError } from "../src/lib/safeUrl.js";
import { validateListenBrainzToken } from "../src/services/scrobble.js";

// A stand-in ListenBrainz-compatible server on loopback.
let server: http.Server;
let base = "";
const seen: { method: string; url: string; auth?: string; body: string }[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (req.url === "/lb/1/validate-token") {
        return req.headers.authorization === "Token good"
          ? json(200, { valid: true, user_name: "alice" })
          : json(200, { valid: false });
      }
      if (req.url === "/novalidate/1/validate-token") return json(404, { error: "no such route" });
      if (req.url === "/redirect/1/validate-token") {
        res.writeHead(302, { Location: "/lb/1/validate-token" });
        return res.end();
      }
      if (req.url === "/echo") return json(200, { got: body });
      json(500, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

test("guardedRequest refuses a loopback literal unless private hosts are allowed", async () => {
  await assert.rejects(guardedRequest(`${base}/echo`), UnsafeUrlError);
  const r = await guardedRequest(`${base}/echo`, { method: "POST", body: "hi", allowPrivate: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { got: "hi" });
});

test("guardedRequest refuses a host NAME that resolves to loopback (checked at connect time)", async () => {
  const port = new URL(base).port;
  const before = seen.length;
  await assert.rejects(guardedRequest(`http://localhost:${port}/echo`), UnsafeUrlError);
  assert.equal(seen.length, before, "no request may reach the server");
});

test("guardedRequest refuses non-http URLs and embedded credentials", async () => {
  await assert.rejects(guardedRequest("file:///etc/passwd"), UnsafeUrlError);
  await assert.rejects(guardedRequest("http://u:p@127.0.0.1/"), UnsafeUrlError);
});

test("validateListenBrainzToken against a custom server", async () => {
  assert.deepEqual(await validateListenBrainzToken("good", `${base}/lb`, true), {
    valid: true,
    username: "alice",
  });
  assert.deepEqual(await validateListenBrainzToken("bad", `${base}/lb`, true), {
    valid: false,
    username: null,
  });
  assert.equal(seen.at(-1)!.auth, "Token bad");
});

test("a custom server without validate-token (404) is accepted, name unknown", async () => {
  assert.deepEqual(await validateListenBrainzToken("any", `${base}/novalidate`, true), {
    valid: true,
    username: null,
  });
});

test("redirects are not followed", async () => {
  await assert.rejects(validateListenBrainzToken("good", `${base}/redirect`, true));
});

test("a non-admin can't validate against a private address", async () => {
  await assert.rejects(validateListenBrainzToken("good", `${base}/lb`, false), UnsafeUrlError);
});
