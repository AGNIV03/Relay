import "./helpers/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertResolvesPublic,
  isPrivateAddress,
  parseBaseUrl,
  UnsafeUrlError,
} from "../src/lib/safeUrl.js";

test("isPrivateAddress: loopback, private, link-local and reserved IPv4", () => {
  for (const ip of [
    "127.0.0.1", "127.8.9.1", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.10",
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("isPrivateAddress: public IPv4", () => {
  for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "172.15.0.1", "100.128.0.1", "193.0.0.1"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("isPrivateAddress: IPv6 forms", () => {
  for (const ip of ["::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "[::1]"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
});

test("isPrivateAddress: IPv4-mapped IPv6 follows the embedded address", () => {
  assert.equal(isPrivateAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateAddress("::ffff:7f00:1"), true);
  assert.equal(isPrivateAddress("::ffff:10.1.2.3"), true);
  assert.equal(isPrivateAddress("::ffff:8.8.8.8"), false);
  assert.equal(isPrivateAddress("::ffff:808:808"), false);
});

test("isPrivateAddress: junk counts as private", () => {
  for (const ip of ["", "localhost", "999.1.1.1", "1.2.3", "not-an-ip"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("parseBaseUrl: normalises and strips query, fragment and trailing slashes", () => {
  assert.equal(parseBaseUrl(" https://Example.com/apis/listenbrainz/?x=1#y ").toString(),
    "https://example.com/apis/listenbrainz");
  assert.equal(parseBaseUrl("http://koito.example:4110").toString(), "http://koito.example:4110/");
});

test("parseBaseUrl: refuses non-http schemes, credentials and junk", () => {
  for (const raw of ["ftp://example.com", "file:///etc/passwd", "javascript:alert(1)",
    "https://user:pw@example.com", "https://user@example.com", "example.com", ""]) {
    assert.throws(() => parseBaseUrl(raw), UnsafeUrlError, raw);
  }
});

test("assertResolvesPublic: literal addresses need no DNS", async () => {
  await assertResolvesPublic(new URL("https://1.1.1.1/"));
  for (const raw of ["http://127.0.0.1:4000/", "http://[::1]/", "http://169.254.169.254/",
    "http://192.168.0.2/", "http://[::ffff:127.0.0.1]/"]) {
    await assert.rejects(assertResolvesPublic(new URL(raw)), UnsafeUrlError, raw);
  }
});

test("assertResolvesPublic: localhost resolves to loopback and is refused", async () => {
  await assert.rejects(assertResolvesPublic(new URL("http://localhost:5432/")), UnsafeUrlError);
});
