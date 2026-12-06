import "./helpers/env.js";
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import {
  LB_DEFAULT_API,
  listenPayload,
  normaliseListenBrainzUrl,
  submitProblem,
  UnsafeUrlError,
} from "../src/services/scrobble.js";

test("normaliseListenBrainzUrl: empty and the official address mean the default", () => {
  assert.equal(normaliseListenBrainzUrl(undefined), null);
  assert.equal(normaliseListenBrainzUrl(null), null);
  assert.equal(normaliseListenBrainzUrl("   "), null);
  assert.equal(normaliseListenBrainzUrl(LB_DEFAULT_API), null);
  assert.equal(normaliseListenBrainzUrl("https://api.listenbrainz.org/"), null);
  assert.equal(normaliseListenBrainzUrl("https://api.listenbrainz.org/1/"), null);
});

test("normaliseListenBrainzUrl: custom servers keep their path, minus /1 and slashes", () => {
  assert.equal(normaliseListenBrainzUrl("https://koito.example.com/apis/listenbrainz/1"),
    "https://koito.example.com/apis/listenbrainz");
  assert.equal(normaliseListenBrainzUrl("http://maloja.example.com:42010/apis/listenbrainz/"),
    "http://maloja.example.com:42010/apis/listenbrainz");
  assert.equal(normaliseListenBrainzUrl("https://lb.example.com"), "https://lb.example.com");
});

test("normaliseListenBrainzUrl: refuses unsafe input", () => {
  assert.throws(() => normaliseListenBrainzUrl("file:///etc/passwd"), UnsafeUrlError);
  assert.throws(() => normaliseListenBrainzUrl("https://a:b@example.com"), UnsafeUrlError);
  assert.throws(() => normaliseListenBrainzUrl("nonsense"), UnsafeUrlError);
});

const track = { title: "Song", artist: "Artist", album: "Album", duration: 201.4, mbRecordingId: "mbid-1" };

test("listenPayload: playing now carries no timestamp", () => {
  const p = listenPayload(track, null) as { listen_type: string; payload: Record<string, unknown>[] };
  assert.equal(p.listen_type, "playing_now");
  assert.equal(p.payload.length, 1);
  assert.equal("listened_at" in p.payload[0], false);
});

test("listenPayload: a scrobble carries the start time in whole seconds", () => {
  const at = new Date("2026-12-05T10:00:00.900Z");
  const p = listenPayload(track, at) as {
    listen_type: string;
    payload: { listened_at: number; track_metadata: Record<string, unknown> }[];
  };
  assert.equal(p.listen_type, "single");
  assert.equal(p.payload[0].listened_at, Math.floor(at.getTime() / 1000));
  const md = p.payload[0].track_metadata;
  assert.equal(md.artist_name, "Artist");
  assert.equal(md.track_name, "Song");
  assert.equal(md.release_name, "Album");
  assert.deepEqual(md.additional_info, {
    media_player: "Relay",
    submission_client: "Relay",
    duration_ms: 201400,
    recording_mbid: "mbid-1",
  });
});

test("listenPayload: optional fields are omitted when unknown", () => {
  const p = listenPayload({ title: "S", artist: "A", album: null, duration: 0, mbRecordingId: null }, null) as {
    payload: { track_metadata: Record<string, unknown> }[];
  };
  const md = p.payload[0].track_metadata;
  assert.equal("release_name" in md, false);
  assert.deepEqual(md.additional_info, { media_player: "Relay", submission_client: "Relay" });
});

describe("submitProblem", () => {
  it("explains an unverified email address", () => {
    const msg = submitProblem({
      code: 401,
      error: "The listens were rejected because your MetaBrainz account does not have a verified email address.",
    });
    assert.match(msg, /email address is not verified/);
    assert.match(msg, /metabrainz\.org\/profile/);
  });

  it("never passes the upstream text through", () => {
    const msg = submitProblem({ error: "<script>alert(1)</script> visit evil.example" });
    assert.doesNotMatch(msg, /script|evil/);
    assert.match(submitProblem(null), /refusing your listens/);
  });
});
