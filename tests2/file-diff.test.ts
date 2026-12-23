// =============================================================================
// File diff unit tests — bounded pre-image baselines + unified diffs.
// Run: node ./node_modules/tsx/dist/cli.mjs --test ./tests2/file-diff.test.ts
// =============================================================================
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureFileBefore,
  clearFileBaselines,
  DEFAULT_MAX_DIFF_BYTES,
  fileDiffSince,
  unifiedDiff,
} from "../src/session/file-diff.js";

const TRUNCATION_MARKER = "... [diff truncated]\n";

function numbered(n: number): string {
  return Array.from({ length: n }, (_, i) => `line${i + 1}`).join("\n") + "\n";
}

function numberedBig(prefix: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(5, "0")}`).join("\n") + "\n";
}

/** Temp dir + baseline-store cleanup, including when an assertion fails. */
function withTempDir(fn: (dir: string) => void): void {
  clearFileBaselines();
  const dir = mkdtempSync(join(tmpdir(), "ouro-file-diff-"));
  try {
    fn(dir);
  } finally {
    clearFileBaselines();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- pure unifiedDiff helper ------------------------------------------------

test("unifiedDiff: standard hunks with 3 lines of context, plus insert/delete hunks", () => {
  const before = numbered(12);
  const after = before.replace("line6\n", "LINE6\n");
  const res = unifiedDiff(before, after, "sample.txt");
  assert.equal(res.truncated, false);
  assert.equal(
    res.diff,
    [
      "--- a/sample.txt",
      "+++ b/sample.txt",
      "@@ -3,7 +3,7 @@",
      " line3",
      " line4",
      " line5",
      "-line6",
      "+LINE6",
      " line7",
      " line8",
      " line9",
      "",
    ].join("\n"),
  );
  assert.deepEqual(unifiedDiff(before, after, "sample.txt"), res, "deterministic output");

  // Insertion-only and deletion-only hunks keep accurate line counts.
  assert.equal(
    unifiedDiff("a\nb\nc\n", "a\nb\nX\nY\nc\n", "ins.txt").diff,
    "--- a/ins.txt\n+++ b/ins.txt\n@@ -1,3 +1,5 @@\n a\n b\n+X\n+Y\n c\n",
  );
  assert.equal(
    unifiedDiff("a\nb\nc\nd\ne\n", "a\nb\nc\ne\n", "del.txt").diff,
    "--- a/del.txt\n+++ b/del.txt\n@@ -1,5 +1,4 @@\n a\n b\n c\n-d\n e\n",
  );
});

test("unifiedDiff: merges nearby changes and splits distant hunks", () => {
  const base = numbered(30);
  const merged = unifiedDiff(
    base,
    base.replace("line3\n", "LINE3\n").replace("line10\n", "LINE10\n"),
    "merge.txt",
  );
  assert.equal(merged.truncated, false);
  assert.equal((merged.diff.match(/^@@ /gm) ?? []).length, 1, "changes 6 equal lines apart share a hunk");
  assert.ok(merged.diff.startsWith("--- a/merge.txt\n+++ b/merge.txt\n@@ -1,13 +1,13 @@\n"));

  const split = unifiedDiff(
    base,
    base.replace("line3\n", "LINE3\n").replace("line25\n", "LINE25\n"),
    "split.txt",
  );
  assert.equal(split.truncated, false);
  assert.equal((split.diff.match(/^@@ /gm) ?? []).length, 2, "far-apart changes split into two hunks");
  assert.ok(split.diff.includes("@@ -1,6 +1,6 @@"));
  assert.ok(split.diff.includes("@@ -22,7 +22,7 @@"));
});

test("unifiedDiff: creation, deletion, empty files and absent sides", () => {
  assert.deepEqual(unifiedDiff(null, "a\nb\n", "new.txt"), {
    diff: "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n",
    truncated: false,
  });
  assert.equal(unifiedDiff("a\nb\n", null, "old.txt").diff, "--- a/old.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n");
  // Existence changes on empty files still produce a (header-only) diff.
  assert.equal(unifiedDiff(null, "", "empty.txt").diff, "--- /dev/null\n+++ b/empty.txt\n");
  assert.equal(unifiedDiff("", null, "empty.txt").diff, "--- a/empty.txt\n+++ /dev/null\n");
  assert.equal(unifiedDiff("", "x\n", "e.txt").diff, "--- a/e.txt\n+++ b/e.txt\n@@ -0,0 +1,1 @@\n+x\n");
  assert.equal(unifiedDiff("x\n", "", "e.txt").diff, "--- a/e.txt\n+++ b/e.txt\n@@ -1,1 +0,0 @@\n-x\n");
  // Both absent / both empty = no change; undefined is treated as absent too.
  assert.deepEqual(unifiedDiff(null, undefined), { diff: "", truncated: false });
  assert.deepEqual(unifiedDiff(undefined, null), { diff: "", truncated: false });
  assert.deepEqual(unifiedDiff("", "", "e.txt"), { diff: "", truncated: false });
  assert.equal(unifiedDiff(undefined, "", "e.txt").diff, "--- /dev/null\n+++ b/e.txt\n");
});

test("unifiedDiff: marks lines missing a trailing newline", () => {
  assert.equal(
    unifiedDiff("a\nb", "a\nc", "eol.txt").diff,
    [
      "--- a/eol.txt",
      "+++ b/eol.txt",
      "@@ -1,2 +1,2 @@",
      " a",
      "-b",
      "\\ No newline at end of file",
      "+c",
      "\\ No newline at end of file",
      "",
    ].join("\n"),
  );
  assert.equal(
    unifiedDiff("a\nb", "a\nb\n", "eol.txt").diff,
    ["--- a/eol.txt", "+++ b/eol.txt", "@@ -1,2 +1,2 @@", " a", "-b", "\\ No newline at end of file", "+b", ""].join("\n"),
  );
});

test("unifiedDiff: normalizes CRLF and lone CR to LF before diffing", () => {
  assert.deepEqual(unifiedDiff("a\r\nb\r\n", "a\nb\n", "crlf.txt"), { diff: "", truncated: false });
  assert.equal(unifiedDiff("a\rb\r", "a\nb\n", "cr.txt").diff, "");
  const changed = unifiedDiff("a\r\nb\r\n", "a\r\nB\r\nc\r\n", "crlf.txt");
  assert.equal(changed.diff, "--- a/crlf.txt\n+++ b/crlf.txt\n@@ -1,2 +1,3 @@\n a\n-b\n+B\n+c\n");
  assert.ok(!changed.diff.includes("\r"));
});

test("unifiedDiff: caps output at the default 200 KiB and at an explicit limit", () => {
  const before = numberedBig("old-", 10_000);
  const after = numberedBig("new-", 10_000);
  const res = unifiedDiff(before, after, "big.txt");
  assert.equal(res.truncated, true);
  assert.ok(Buffer.byteLength(res.diff, "utf8") <= DEFAULT_MAX_DIFF_BYTES);
  assert.ok(res.diff.startsWith("--- a/big.txt\n+++ b/big.txt\n@@ -1,10000 +1,10000 @@\n"));
  assert.ok(res.diff.endsWith(TRUNCATION_MARKER));
  assert.ok(!res.diff.includes("\uFFFD"), "truncation leaves valid UTF-8");

  const small = unifiedDiff(numbered(12), numbered(12).replace("line6\n", "LINE6\n"), "sample.txt", { maxBytes: 90 });
  assert.equal(small.truncated, true);
  assert.ok(Buffer.byteLength(small.diff, "utf8") <= 90);
  assert.ok(small.diff.startsWith("--- a/sample.txt\n+++ b/sample.txt\n"));
  assert.ok(small.diff.endsWith(TRUNCATION_MARKER));

  const tiny = unifiedDiff("a\n", "b\n", "tiny.txt", { maxBytes: 10 });
  assert.equal(tiny.truncated, true);
  assert.equal(Buffer.byteLength(tiny.diff, "utf8"), 10);
  assert.deepEqual(unifiedDiff("a\n", "b\n", "tiny.txt", { maxBytes: 0 }), { diff: "", truncated: true });
});

test("unifiedDiff: large replacement blocks stay bounded and deterministic", () => {
  const before = numberedBig("old-", 1200);
  const after = numberedBig("new-", 1200);
  const res = unifiedDiff(before, after, "fallback.txt");
  assert.equal(res.truncated, false);
  assert.equal((res.diff.match(/^@@ /gm) ?? []).length, 1);
  assert.ok(res.diff.includes("@@ -1,1200 +1,1200 @@\n"));
  const body = res.diff.split("\n");
  assert.equal(body.filter((l) => l.startsWith("-old-")).length, 1200);
  assert.equal(body.filter((l) => l.startsWith("+new-")).length, 1200);
  const firstPlus = body.findIndex((l) => l.startsWith("+new-"));
  const lastMinus = body.lastIndexOf("-old-01199");
  assert.ok(lastMinus >= 0 && lastMinus < firstPlus, "fallback emits removals before additions");
  assert.equal(unifiedDiff(before, after, "fallback.txt").diff, res.diff);
});

// ---- capture / fileDiffSince ------------------------------------------------

test("file-diff: creation diffs from /dev/null and first capture stays the baseline", () => {
  withTempDir((dir) => {
    const file = join(dir, "created.txt");
    const session = "fd-create";
    assert.equal(captureFileBefore(session, file), true);
    writeFileSync(file, "first\nsecond\n", "utf8");
    const res = fileDiffSince(session, file);
    assert.equal(res.ok, true);
    assert.equal(res.baseline, true);
    assert.equal(res.existed, false);
    assert.equal(res.path, file);
    assert.equal(res.before, undefined);
    assert.equal(res.beforeBytes, 0);
    assert.equal(res.after, "first\nsecond\n");
    assert.equal(res.afterBytes, 13);
    assert.equal(res.unchanged, false);
    assert.equal(res.truncated, undefined);
    assert.equal(res.diff, "--- /dev/null\n+++ b/created.txt\n@@ -0,0 +1,2 @@\n+first\n+second\n");

    // A second capture is a no-op: the baseline is still "absent", so the diff remains a creation.
    assert.equal(captureFileBefore(session, file), true);
    writeFileSync(file, "first\nsecond\nthird\n", "utf8");
    const again = fileDiffSince(session, file);
    assert.equal(again.ok, true);
    assert.equal(again.baseline, true);
    assert.equal(again.existed, false);
    assert.equal(again.before, undefined);
    assert.equal(again.after, "first\nsecond\nthird\n");
    assert.equal(again.diff, "--- /dev/null\n+++ b/created.txt\n@@ -0,0 +1,3 @@\n+first\n+second\n+third\n");
  });
});

test("file-diff: modified file returns an exact hunk; first capture wins over later captures", () => {
  withTempDir((dir) => {
    const file = join(dir, "sample.txt");
    const session = "fd-modify";
    const before = numbered(12);
    const expectedAfter = before.replace("line6\n", "LINE6\n").replace("line12\n", "LINE12\n");
    writeFileSync(file, before, "utf8");
    assert.equal(captureFileBefore(session, file), true);
    writeFileSync(file, expectedAfter, "utf8");
    assert.equal(captureFileBefore(session, file), true, "later capture returns true but does not refresh");

    const res = fileDiffSince(session, file);
    assert.equal(res.ok, true);
    assert.equal(res.baseline, true);
    assert.equal(res.existed, true);
    assert.equal(res.before, before);
    assert.equal(res.after, expectedAfter);
    assert.equal(res.beforeBytes, Buffer.byteLength(before, "utf8"));
    assert.equal(res.afterBytes, Buffer.byteLength(expectedAfter, "utf8"));
    assert.equal(res.unchanged, false);
    assert.equal(res.truncated, undefined);
    assert.equal(
      res.diff,
      [
        "--- a/sample.txt",
        "+++ b/sample.txt",
        "@@ -3,10 +3,10 @@",
        " line3",
        " line4",
        " line5",
        "-line6",
        "+LINE6",
        " line7",
        " line8",
        " line9",
        " line10",
        " line11",
        "-line12",
        "+LINE12",
        "",
      ].join("\n"),
    );
  });
});

test("file-diff: deletion diffs to /dev/null, including empty files and still-absent paths", () => {
  withTempDir((dir) => {
    const session = "fd-delete";
    const file = join(dir, "removed.txt");
    writeFileSync(file, "one\ntwo\n", "utf8");
    assert.equal(captureFileBefore(session, file), true);
    rmSync(file);
    const res = fileDiffSince(session, file);
    assert.equal(res.ok, true);
    assert.equal(res.baseline, true);
    assert.equal(res.existed, true);
    assert.equal(res.before, "one\ntwo\n");
    assert.equal(res.beforeBytes, 8);
    assert.equal(res.after, undefined);
    assert.equal(res.afterBytes, 0);
    assert.equal(res.unchanged, false);
    assert.equal(res.diff, "--- a/removed.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n");

    // Empty file creation: existence changed, so diff is header-only rather than unchanged.
    const newEmpty = join(dir, "new-empty.txt");
    assert.equal(captureFileBefore(session, newEmpty), true);
    writeFileSync(newEmpty, "", "utf8");
    const created = fileDiffSince(session, newEmpty);
    assert.equal(created.ok, true);
    assert.equal(created.existed, false);
    assert.equal(created.after, "");
    assert.equal(created.afterBytes, 0);
    assert.equal(created.unchanged, false);
    assert.equal(created.diff, "--- /dev/null\n+++ b/new-empty.txt\n");

    // Empty file deletion: same, towards /dev/null.
    const oldEmpty = join(dir, "old-empty.txt");
    writeFileSync(oldEmpty, "", "utf8");
    assert.equal(captureFileBefore(session, oldEmpty), true);
    rmSync(oldEmpty);
    const deleted = fileDiffSince(session, oldEmpty);
    assert.equal(deleted.ok, true);
    assert.equal(deleted.existed, true);
    assert.equal(deleted.before, "");
    assert.equal(deleted.after, undefined);
    assert.equal(deleted.afterBytes, 0);
    assert.equal(deleted.unchanged, false);
    assert.equal(deleted.diff, "--- a/old-empty.txt\n+++ /dev/null\n");

    // Baseline says absent and the file is still absent: unchanged, no diff.
    const never = join(dir, "never.txt");
    assert.equal(captureFileBefore(session, never), true);
    const stillMissing = fileDiffSince(session, never);
    assert.equal(stillMissing.ok, true);
    assert.equal(stillMissing.baseline, true);
    assert.equal(stillMissing.existed, false);
    assert.equal(stillMissing.unchanged, true);
    assert.equal(stillMissing.diff, "");
    assert.equal(stillMissing.before, undefined);
    assert.equal(stillMissing.after, undefined);
    assert.equal(stillMissing.beforeBytes, 0);
    assert.equal(stillMissing.afterBytes, 0);
  });
});

test("file-diff: unchanged returns an empty diff; no baseline is reported without reading the file", () => {
  withTempDir((dir) => {
    const file = join(dir, "same.txt");
    const session = "fd-same";
    writeFileSync(file, "same\n", "utf8");
    const none = fileDiffSince(session, file);
    assert.equal(none.ok, true);
    assert.equal(none.baseline, false);
    assert.equal(none.existed, false);
    assert.equal(none.diff, "");
    assert.equal(none.error, "no baseline");
    assert.equal(none.before, undefined);
    assert.equal(none.after, undefined);
    const missingNone = fileDiffSince(session, join(dir, "does-not-exist.txt"));
    assert.equal(missingNone.ok, true);
    assert.equal(missingNone.baseline, false);
    assert.equal(missingNone.error, "no baseline");

    assert.equal(captureFileBefore(session, file), true);
    const same = fileDiffSince(session, file);
    assert.equal(same.ok, true);
    assert.equal(same.baseline, true);
    assert.equal(same.existed, true);
    assert.equal(same.before, "same\n");
    assert.equal(same.after, "same\n");
    assert.equal(same.unchanged, true);
    assert.equal(same.diff, "");
    assert.equal(same.error, undefined);
    assert.equal(same.truncated, undefined);
    writeFileSync(file, "same\n", "utf8");
    assert.equal(fileDiffSince(session, file).unchanged, true);
  });
});

test("file-diff: CRLF and LF are equivalent when unchanged; edits diff in LF and byte counts stay raw", () => {
  withTempDir((dir) => {
    const file = join(dir, "crlf.txt");
    const session = "fd-crlf";
    writeFileSync(file, "alpha\r\nbeta\r\n", "utf8");
    assert.equal(captureFileBefore(session, file), true);
    writeFileSync(file, "alpha\nbeta\n", "utf8");
    const eolOnly = fileDiffSince(session, file);
    assert.equal(eolOnly.ok, true);
    assert.equal(eolOnly.unchanged, true);
    assert.equal(eolOnly.diff, "");
    assert.equal(eolOnly.before, "alpha\nbeta\n");
    assert.equal(eolOnly.after, "alpha\nbeta\n");
    assert.equal(eolOnly.beforeBytes, 13);
    assert.equal(eolOnly.afterBytes, 11);

    writeFileSync(file, "alpha\r\nbeta\r\ngamma\r\n", "utf8");
    const edited = fileDiffSince(session, file);
    assert.equal(edited.ok, true);
    assert.equal(edited.unchanged, false);
    assert.equal(edited.diff, "--- a/crlf.txt\n+++ b/crlf.txt\n@@ -1,2 +1,3 @@\n alpha\n beta\n+gamma\n");
    assert.ok(!edited.diff.includes("\r"));
    assert.equal(edited.beforeBytes, 13);
    assert.equal(edited.afterBytes, 20);
  });
});

test("file-diff: baselines are session-scoped and independent", () => {
  withTempDir((dir) => {
    const file = join(dir, "shared.txt");
    writeFileSync(file, "v1\n", "utf8");
    assert.equal(captureFileBefore("iso-a", file), true);
    writeFileSync(file, "v2\n", "utf8");
    assert.equal(captureFileBefore("iso-b", file), true);
    writeFileSync(file, "v3\n", "utf8");

    const a = fileDiffSince("iso-a", file);
    const b = fileDiffSince("iso-b", file);
    assert.equal(a.before, "v1\n");
    assert.equal(a.after, "v3\n");
    assert.ok(a.diff.includes("-v1\n+v3"));
    assert.equal(b.before, "v2\n");
    assert.equal(b.after, "v3\n");
    assert.ok(b.diff.includes("-v2\n+v3"));

    const c = fileDiffSince("iso-c", file);
    assert.equal(c.ok, true);
    assert.equal(c.baseline, false);
    assert.equal(c.error, "no baseline");
    // Reading a baseline never consumes or evicts another session's entry.
    assert.equal(fileDiffSince("iso-a", file).baseline, true);
    assert.equal(fileDiffSince("iso-b", file).baseline, true);
  });
});

test("file-diff: clearFileBaselines scopes by session, then clears all; recapture starts fresh", () => {
  withTempDir((dir) => {
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "a0\n", "utf8");
    writeFileSync(b, "b0\n", "utf8");
    assert.equal(captureFileBefore("clear-a", a), true);
    assert.equal(captureFileBefore("clear-b", b), true);
    clearFileBaselines("clear-a");
    assert.equal(fileDiffSince("clear-a", a).baseline, false);
    assert.equal(fileDiffSince("clear-b", b).baseline, true);
    clearFileBaselines("clear-unknown");
    assert.equal(fileDiffSince("clear-b", b).baseline, true);
    clearFileBaselines();
    assert.equal(fileDiffSince("clear-b", b).baseline, false);

    // After clearing, a new capture records the current content as the baseline.
    writeFileSync(a, "a1\n", "utf8");
    assert.equal(captureFileBefore("clear-a", a), true);
    writeFileSync(a, "a2\n", "utf8");
    const again = fileDiffSince("clear-a", a);
    assert.equal(again.baseline, true);
    assert.equal(again.before, "a1\n");
    assert.equal(again.after, "a2\n");
    assert.ok(again.diff.includes("-a1\n+a2"));
  });
});

test("file-diff: binary files are recorded as bounded, unavailable baselines (never thrown/read as text)", () => {
  withTempDir((dir) => {
    const session = "fd-binary";
    const file = join(dir, "data.bin");
    writeFileSync(file, Buffer.from([0x61, 0x00, 0x62]));
    assert.equal(captureFileBefore(session, file), true);
    const res = fileDiffSince(session, file);
    assert.equal(res.ok, false);
    assert.equal(res.baseline, true);
    assert.equal(res.existed, true);
    assert.equal(res.before, undefined);
    assert.equal(res.after, undefined);
    assert.equal(res.beforeBytes, 3);
    assert.equal(res.afterBytes, 3);
    assert.equal(res.diff, "");
    assert.equal(res.truncated, true);
    assert.match(res.error ?? "", /baseline unavailable.*binary/i);
    assert.match(res.error ?? "", /current file is binary/i);

    // Text baseline that becomes binary: before is known, no after text and no diff.
    const textThenBinary = join(dir, "text-then-binary.txt");
    writeFileSync(textThenBinary, "hello\n", "utf8");
    assert.equal(captureFileBefore(session, textThenBinary), true);
    writeFileSync(textThenBinary, Buffer.from([0x68, 0x69, 0x00]));
    const nowBinary = fileDiffSince(session, textThenBinary);
    assert.equal(nowBinary.ok, false);
    assert.equal(nowBinary.baseline, true);
    assert.equal(nowBinary.before, "hello\n");
    assert.equal(nowBinary.beforeBytes, 6);
    assert.equal(nowBinary.after, undefined);
    assert.equal(nowBinary.afterBytes, 3);
    assert.equal(nowBinary.diff, "");
    assert.equal(nowBinary.truncated, true);
    assert.match(nowBinary.error ?? "", /current file is binary/i);

    // Binary baseline that later becomes text: still no diff (no trustworthy before text).
    writeFileSync(file, "now text\n", "utf8");
    const nowText = fileDiffSince(session, file);
    assert.equal(nowText.ok, false);
    assert.equal(nowText.baseline, true);
    assert.equal(nowText.before, undefined);
    assert.equal(nowText.after, "now text\n");
    assert.equal(nowText.afterBytes, 9);
    assert.equal(nowText.diff, "");
    assert.equal(nowText.truncated, true);
    assert.match(nowText.error ?? "", /baseline unavailable.*binary/i);
  });
});

test("file-diff: oversized files are unavailable (no partial-text diff) at both capture and current read", () => {
  withTempDir((dir) => {
    const session = "fd-large";
    const big = join(dir, "large.txt");
    writeFileSync(big, "x".repeat(200), "utf8");
    assert.equal(captureFileBefore(session, big, { maxBytes: 64 }), true);
    const res = fileDiffSince(session, big, { maxBytes: 64 });
    assert.equal(res.ok, false);
    assert.equal(res.baseline, true);
    assert.equal(res.existed, true);
    assert.equal(res.before, undefined);
    assert.equal(res.after, undefined);
    assert.equal(res.beforeBytes, 200);
    assert.equal(res.afterBytes, 200);
    assert.equal(res.diff, "");
    assert.equal(res.truncated, true);
    assert.match(res.error ?? "", /baseline unavailable.*too large/i);
    assert.match(res.error ?? "", /current file is too large/i);

    // Shrinking the file does not make an unavailable baseline diffable.
    writeFileSync(big, "small now\n", "utf8");
    const shrunk = fileDiffSince(session, big, { maxBytes: 64 });
    assert.equal(shrunk.ok, false);
    assert.equal(shrunk.before, undefined);
    assert.equal(shrunk.after, "small now\n");
    assert.equal(shrunk.afterBytes, 10);
    assert.equal(shrunk.diff, "");
    assert.equal(shrunk.truncated, true);
    assert.match(shrunk.error ?? "", /baseline unavailable.*too large/i);

    // A text baseline whose file grows past the read cap yields no partial diff.
    const growing = join(dir, "growing.txt");
    writeFileSync(growing, "small\n", "utf8");
    assert.equal(captureFileBefore(session, growing), true);
    writeFileSync(growing, "y".repeat(200), "utf8");
    const grown = fileDiffSince(session, growing, { maxBytes: 64 });
    assert.equal(grown.ok, false);
    assert.equal(grown.before, "small\n");
    assert.equal(grown.beforeBytes, 6);
    assert.equal(grown.after, undefined);
    assert.equal(grown.afterBytes, 200);
    assert.equal(grown.diff, "");
    assert.equal(grown.truncated, true);
    assert.match(grown.error ?? "", /current file is too large/i);

    // The default 256 KiB cap still applies when no opts are given.
    const huge = join(dir, "huge.txt");
    writeFileSync(huge, "z".repeat(256 * 1024 + 1), "utf8");
    assert.equal(captureFileBefore(session, huge), true);
    const hugeRes = fileDiffSince(session, huge);
    assert.equal(hugeRes.ok, false);
    assert.equal(hugeRes.baseline, true);
    assert.equal(hugeRes.before, undefined);
    assert.equal(hugeRes.truncated, true);
    assert.ok(hugeRes.error);
  });
});

test("file-diff: non-regular paths and bad arguments fail safely without throwing", () => {
  withTempDir((dir) => {
    const folder = join(dir, "folder");
    mkdirSync(folder);
    assert.equal(captureFileBefore("fd-dir", folder), true);
    const dirRes = fileDiffSince("fd-dir", folder);
    assert.equal(dirRes.ok, false);
    assert.equal(dirRes.baseline, true);
    assert.equal(dirRes.existed, true);
    assert.equal(dirRes.before, undefined);
    assert.equal(dirRes.after, undefined);
    assert.equal(dirRes.diff, "");
    assert.ok((dirRes.error ?? "").length > 0);

    assert.equal(captureFileBefore("", folder), false);
    assert.equal(captureFileBefore("fd-invalid", ""), false);
    assert.equal(captureFileBefore("fd-invalid", null as unknown as string), false);
    const badSession = fileDiffSince("", folder);
    assert.equal(badSession.ok, false);
    assert.equal(badSession.baseline, false);
    assert.match(badSession.error ?? "", /session/i);
    const badPath = fileDiffSince("fd-invalid", "");
    assert.equal(badPath.ok, false);
    assert.match(badPath.error ?? "", /path/i);

    // No baseline means the current path is never inspected — even a directory succeeds softly.
    const noBase = fileDiffSince("fd-nobase", folder);
    assert.equal(noBase.ok, true);
    assert.equal(noBase.baseline, false);
    assert.equal(noBase.error, "no baseline");
    clearFileBaselines("never-existed");
  });
});

test("file-diff: resolves relative paths to absolute and keeps header labels cwd-relative/basename", () => {
  clearFileBaselines();
  const oldCwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "ouro-file-diff-rel-"));
  let outside: string | undefined;
  try {
    process.chdir(dir);
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "a.txt"), "before\n", "utf8");
    assert.equal(captureFileBefore("fd-rel", join("sub", "a.txt")), true);
    writeFileSync(join(dir, "sub", "a.txt"), "after\n", "utf8");
    const res = fileDiffSince("fd-rel", "sub/a.txt");
    assert.equal(res.ok, true);
    assert.equal(res.path, join(dir, "sub", "a.txt"));
    assert.equal(res.diff, "--- a/sub/a.txt\n+++ b/sub/a.txt\n@@ -1,1 +1,1 @@\n-before\n+after\n");

    // A path outside the cwd uses just its basename in headers (no absolute home path).
    outside = mkdtempSync(join(tmpdir(), "ouro-file-diff-out-"));
    const file = join(outside, "outside.txt");
    writeFileSync(file, "old\n", "utf8");
    assert.equal(captureFileBefore("fd-rel-out", file), true);
    writeFileSync(file, "new\n", "utf8");
    const outRes = fileDiffSince("fd-rel-out", file);
    assert.equal(outRes.path, file);
    assert.ok(outRes.diff.startsWith("--- a/outside.txt\n+++ b/outside.txt\n"));
  } finally {
    process.chdir(oldCwd);
    clearFileBaselines();
    if (outside) rmSync(outside, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file-diff: large diffs are capped/truncated while before/after remain bounded and complete", () => {
  withTempDir((dir) => {
    const session = "fd-truncate";
    const file = join(dir, "big.txt");
    const before = numberedBig("old-", 10_000);
    const after = numberedBig("new-", 10_000);
    writeFileSync(file, before, "utf8");
    assert.equal(captureFileBefore(session, file), true);
    writeFileSync(file, after, "utf8");
    const res = fileDiffSince(session, file);
    assert.equal(res.ok, true);
    assert.equal(res.baseline, true);
    assert.equal(res.unchanged, false);
    assert.equal(res.truncated, true);
    assert.ok(Buffer.byteLength(res.diff, "utf8") <= DEFAULT_MAX_DIFF_BYTES);
    assert.ok(res.diff.endsWith(TRUNCATION_MARKER));
    assert.equal(res.before, before);
    assert.equal(res.after, after);
    assert.equal(res.beforeBytes, 100_000);
    assert.equal(res.afterBytes, 100_000);

    // A caller-supplied diff cap is honored too.
    const smallBefore = numbered(12);
    const smallAfter = smallBefore.replace("line6\n", "LINE6\n");
    const smallFile = join(dir, "small.txt");
    writeFileSync(smallFile, smallBefore, "utf8");
    assert.equal(captureFileBefore(session, smallFile), true);
    writeFileSync(smallFile, smallAfter, "utf8");
    const capped = fileDiffSince(session, smallFile, { maxDiffBytes: 90 });
    assert.equal(capped.ok, true);
    assert.equal(capped.unchanged, false);
    assert.equal(capped.truncated, true);
    assert.ok(Buffer.byteLength(capped.diff, "utf8") <= 90);
    assert.ok(capped.diff.endsWith(TRUNCATION_MARKER));
    assert.equal(capped.before, smallBefore);
    assert.equal(capped.after, smallAfter);

    // Within the cap, the same diff is complete and not marked truncated.
    const uncapped = fileDiffSince(session, smallFile);
    assert.equal(uncapped.truncated, undefined);
    assert.equal(uncapped.diff, unifiedDiff(smallBefore, smallAfter, "small.txt").diff);
  });
});

test("file-diff: per-session maxFiles evicts oldest baselines and leaves other sessions alone", () => {
  withTempDir((dir) => {
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    const c = join(dir, "c.txt");
    const other = join(dir, "other.txt");
    writeFileSync(a, "a\n", "utf8");
    writeFileSync(b, "b\n", "utf8");
    writeFileSync(c, "c\n", "utf8");
    writeFileSync(other, "o\n", "utf8");
    assert.equal(captureFileBefore("quota-files-other", other, { maxFiles: 2 }), true);
    assert.equal(captureFileBefore("quota-files", a, { maxFiles: 2 }), true);
    assert.equal(captureFileBefore("quota-files", b, { maxFiles: 2 }), true);
    assert.equal(captureFileBefore("quota-files", c, { maxFiles: 2 }), true);
    assert.equal(fileDiffSince("quota-files", a).baseline, false, "oldest per-session baseline evicted");
    assert.equal(fileDiffSince("quota-files", b).baseline, true);
    assert.equal(fileDiffSince("quota-files", c).baseline, true);
    assert.equal(fileDiffSince("quota-files-other", other).baseline, true, "other session unaffected");
  });
});

test("file-diff: global maxTotalBytes evicts oldest captures and refuses entries that cannot fit", () => {
  withTempDir((dir) => {
    const a = join(dir, "big-a.txt");
    const b = join(dir, "big-b.txt");
    const c = join(dir, "tiny-c.txt");
    writeFileSync(a, "a".repeat(600), "utf8");
    writeFileSync(b, "b".repeat(600), "utf8");
    writeFileSync(c, "c", "utf8");
    const budget = 1024;
    assert.equal(captureFileBefore("quota-bytes-a", a, { maxTotalBytes: budget }), true);
    assert.equal(captureFileBefore("quota-bytes-b", b, { maxTotalBytes: budget }), true);
    assert.equal(fileDiffSince("quota-bytes-a", a).baseline, false, "oldest global capture evicted for byte budget");
    assert.equal(fileDiffSince("quota-bytes-b", b).baseline, true);

    // An entry too large for the budget is refused and does NOT wipe existing baselines.
    assert.equal(captureFileBefore("quota-bytes-c", c, { maxTotalBytes: 10 }), false);
    assert.equal(fileDiffSince("quota-bytes-b", b).baseline, true);
    assert.equal(fileDiffSince("quota-bytes-c", c).baseline, false);

    // maxFiles: 0 refuses everything without recording a baseline.
    assert.equal(captureFileBefore("quota-bytes-c", c, { maxFiles: 0 }), false);
    assert.equal(fileDiffSince("quota-bytes-c", c).baseline, false);
  });
});
