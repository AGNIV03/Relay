import "./helpers/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { pruneIsSafe } from "../src/services/scanner.js";

test("nothing missing is always safe", () => {
  assert.equal(pruneIsSafe({ rootReadable: false, total: 0, missing: 0 }), true);
  assert.equal(pruneIsSafe({ rootReadable: true, total: 500, missing: 0 }), true);
});

test("an unreadable music folder never deletes anything", () => {
  assert.equal(pruneIsSafe({ rootReadable: false, total: 500, missing: 1 }), false);
  assert.equal(pruneIsSafe({ rootReadable: false, total: 500, missing: 500 }), false);
});

test("a whole library vanishing at once is treated as an unmounted folder", () => {
  assert.equal(pruneIsSafe({ rootReadable: true, total: 500, missing: 500 }), false);
  assert.equal(pruneIsSafe({ rootReadable: true, total: 4, missing: 4 }), false);
  // ...unless it was only a couple of songs (someone clearing out a test library).
  assert.equal(pruneIsSafe({ rootReadable: true, total: 3, missing: 3 }), true);
});

test("ordinary deletions go through; losing most of a real library does not", () => {
  assert.equal(pruneIsSafe({ rootReadable: true, total: 500, missing: 40 }), true);
  assert.equal(pruneIsSafe({ rootReadable: true, total: 500, missing: 250 }), true);
  assert.equal(pruneIsSafe({ rootReadable: true, total: 500, missing: 251 }), false);
  assert.equal(pruneIsSafe({ rootReadable: true, total: 10, missing: 9 }), true); // small library
});
