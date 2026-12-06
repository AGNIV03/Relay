import "./helpers/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { lyricsKey, mayReplaceAlbumCover } from "../src/services/stagedUploads.js";
import { isUploadableName, safeFileName } from "../src/lib/uploadPaths.js";

test("lyricsKey ignores case and surrounding space, but not the words", () => {
  assert.equal(lyricsKey(" Artist ", "Title"), lyricsKey("artist", " TITLE "));
  assert.notEqual(lyricsKey("Artist", "Title"), lyricsKey("Artist", "Title 2"));
  // Artist and title can't run together into the same key.
  assert.notEqual(lyricsKey("ab", "c"), lyricsKey("a", "bc"));
});

test("mayReplaceAlbumCover: only an explicitly picked image can replace a cover", () => {
  const base = { isAdmin: true, userId: "u1", albumUploaderIds: [] as (string | null)[] };
  assert.equal(mayReplaceAlbumCover({ ...base, coverCustom: false }), false);
  assert.equal(mayReplaceAlbumCover({ ...base, coverCustom: true }), true);
});

test("mayReplaceAlbumCover: a user may restyle only an album that is all theirs", () => {
  const u = { coverCustom: true, isAdmin: false, userId: "u1" };
  assert.equal(mayReplaceAlbumCover({ ...u, albumUploaderIds: [] }), true);
  assert.equal(mayReplaceAlbumCover({ ...u, albumUploaderIds: ["u1", "u1"] }), true);
  assert.equal(mayReplaceAlbumCover({ ...u, albumUploaderIds: ["u1", "u2"] }), false);
  // Scanned tracks have no uploader: they belong to the server operator.
  assert.equal(mayReplaceAlbumCover({ ...u, albumUploaderIds: ["u1", null] }), false);
});

test("safeFileName strips directories and characters Windows forbids", () => {
  assert.equal(safeFileName("song.mp3"), "song.mp3");
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName("C:\\Users\\me\\Music\\a.flac"), "a.flac");
  assert.equal(safeFileName('we<ird>:"na|me?*.mp3'), "we_ird___na_me__.mp3");
  assert.equal(safeFileName(".."), "_");
  assert.equal(safeFileName(".hidden.mp3"), "_hidden.mp3");
  assert.equal(safeFileName(""), "upload");
  assert.equal(path.basename(safeFileName("a/b/c.ogg")), "c.ogg");
});

test("isUploadableName goes by extension, case-insensitively", () => {
  for (const n of ["a.mp3", "a.FLAC", "a.m4a", "a.aac", "a.ogg", "a.opus", "a.wav"]) {
    assert.equal(isUploadableName(n), true, n);
  }
  for (const n of ["a.exe", "a.wma", "a.aiff", "a.mp3.exe", "mp3", "a"]) {
    assert.equal(isUploadableName(n), false, n);
  }
});
