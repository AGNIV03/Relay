import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isUploadable, problemsOf, UPLOAD_EXTENSIONS, type StageResult } from "../src/lib/staged";

describe("upload box helpers", () => {
  it("isUploadable accepts the audio types the server takes, in any case", () => {
    for (const ext of UPLOAD_EXTENSIONS) assert.equal(isUploadable(`song${ext}`), true, ext);
    assert.equal(isUploadable("Song.MP3"), true);
    assert.equal(isUploadable("a.b.c.FlAc"), true);
    assert.equal(isUploadable("наушники.opus"), true);
  });

  it("isUploadable refuses everything else", () => {
    assert.equal(isUploadable("cover.jpg"), false);
    assert.equal(isUploadable("song.mp3.exe"), false);
    assert.equal(isUploadable("mp3"), false);
    assert.equal(isUploadable("noext"), false);
    assert.equal(isUploadable(""), false);
    assert.equal(isUploadable("song."), false);
  });

  const empty: StageResult = { staged: [], duplicateNames: [], failedNames: [], rejected: [] };

  it("problemsOf is empty when everything was staged", () => {
    assert.deepEqual(problemsOf(empty), []);
  });

  it("problemsOf names duplicates and failures", () => {
    const r: StageResult = { ...empty, duplicateNames: ["a.mp3"], failedNames: ["b.mp3"] };
    assert.deepEqual(problemsOf(r), [
      { name: "a.mp3", reason: "Already in the library" },
      { name: "b.mp3", reason: "Couldn't be processed" },
    ]);
  });

  it("problemsOf keeps the server's reason and doesn't list a file twice", () => {
    const r: StageResult = {
      ...empty,
      failedNames: ["bad.txt", "broken.mp3"],
      rejected: [{ name: "bad.txt", reason: "Unsupported file type" }],
    };
    assert.deepEqual(problemsOf(r), [
      { name: "bad.txt", reason: "Unsupported file type" },
      { name: "broken.mp3", reason: "Couldn't be processed" },
    ]);
  });
});
