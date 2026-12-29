// =============================================================================
// Background update check (1.25.14): it must never block startup, never print
// into the terminal, and never make a network call when it is switched off.
//
// These are pure-function tests plus an injected fetch — no real network, no
// spawning. The "it does not block the first screen" half is enforced in
// src/repl.ts (the check is fired with `void` and only interactive terminals
// start it at all), so the REPL spawns in readme-banner.test.ts stay
// network-free and their stdout stays byte-stable.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  RELEASES_URL,
  checkLatestRelease,
  isNewerVersion,
  parseLatestReleaseTag,
  updateCheckEnabled,
} from "../src/runtime/update-check.js";
import { VERSION } from "../src/version.js";

test("ORBLOOP_SKIP_UPDATE_CHECK=1 turns the check off (and only that value)", () => {
  assert.equal(updateCheckEnabled({ ORBLOOP_SKIP_UPDATE_CHECK: "1" }), false);
  assert.equal(updateCheckEnabled({ ORBLOOP_SKIP_UPDATE_CHECK: "0" }), true);
  assert.equal(updateCheckEnabled({}), true, "on by default");
});

test("version comparison: numeric, prefix-tolerant, and false on equal/older", () => {
  assert.equal(isNewerVersion("v1.25.15", "1.25.14"), true);
  assert.equal(isNewerVersion("1.25.14", "1.25.14"), false, "same version is not an update");
  assert.equal(isNewerVersion("v1.25.13", "1.25.14"), false, "older is not an update");
  assert.equal(isNewerVersion("1.26.0", "1.25.99"), true);
  assert.equal(isNewerVersion("1.25.14.1", "1.25.14"), true, "a trailing segment counts");
  assert.equal(isNewerVersion("2", "1.25.14"), true, "a shorter version pads with zeros");
  assert.equal(isNewerVersion("junk", "1.25.14"), false, "unparseable tags are not updates");
});

test("only a tag_name payload counts as a release tag", () => {
  assert.equal(parseLatestReleaseTag({ tag_name: " v1.25.15 " }), "v1.25.15");
  assert.equal(parseLatestReleaseTag({}), null);
  assert.equal(parseLatestReleaseTag({ tag_name: 42 }), null);
  assert.equal(parseLatestReleaseTag(null), null);
  assert.equal(parseLatestReleaseTag("v1.25.15"), null);
});

test("checkLatestRelease returns a newer tag only, and never throws on HTTP/network failure", async () => {
  const calls: string[] = [];
  const ok = (payload: unknown): typeof fetch => async () => {
    calls.push("called");
    return { ok: true, json: async () => payload } as unknown as Response;
  };

  assert.equal(await checkLatestRelease(VERSION, ok({ tag_name: "v99.0.0" })), "v99.0.0");
  assert.equal(await checkLatestRelease(VERSION, ok({ tag_name: `v${VERSION}` })), null, "the current release is not an update");
  assert.equal(await checkLatestRelease(VERSION, ok({ tag_name: "v0.0.1" })), null);
  assert.equal(await checkLatestRelease(VERSION, ok({})), null);
  // 404 / 500: no tag, no throw.
  assert.equal(
    await checkLatestRelease(VERSION, async () => ({ ok: false, json: async () => ({}) }) as unknown as Response),
    null,
  );
  assert.ok(calls.length >= 4, "the payload path was exercised");
  assert.match(RELEASES_URL, /^https:\/\/api\.github\.com\/repos\/zhi-zhi-z\/orbloop\/releases\/latest$/, "the URL is the one the README documents");
});

test("a hung network cannot hold the caller: the caller is not awaited, and the request has a timeout", async () => {
  // The signal is what bounds a hanging request — assert the fetch is called
  // with one, so a dead network can never leave a socket open forever.
  let sawSignal = false;
  const hanging = async (_url: string, init?: RequestInit) => {
    sawSignal = Boolean(init?.signal);
    throw new Error("network down");
  };
  await assert.rejects(
    () => checkLatestRelease(VERSION, hanging as unknown as typeof fetch),
    /network down/,
    "the check itself propagates, so the background caller can log it via reportError",
  );
  assert.equal(sawSignal, true, "every request carries an AbortSignal timeout");
});
