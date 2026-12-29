// Issue #60: an exit code alone cannot say whether a command failed or answered
// "no", and in `a | b` only the last segment's status reaches the caller.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isProbeCommand, parseExitCodeList } from "../src/tools/builtin-tools.js";

test("probe commands are recognised; expected exit codes parse", () => {
  assert.equal(isProbeCommand("grep -c foo bar.txt"), true);
  assert.equal(isProbeCommand("rg needle src | head -3"), false, "the exit code belongs to head, not rg");
  assert.equal(isProbeCommand("node build.js | grep -i error"), true, "last segment decides what the code means");
  assert.equal(isProbeCommand("npm test"), false);
  assert.deepEqual(parseExitCodeList("1"), [1]);
  assert.deepEqual(parseExitCodeList("0,2 3"), [0, 2, 3]);
  assert.deepEqual(parseExitCodeList("999"), []);
});
