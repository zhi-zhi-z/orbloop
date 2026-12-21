// reportError: records/surfaces unexpected non-fatal errors; ignores ENOENT;
// quiet env suppresses only stderr, never the in-memory report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reportError, recentErrorReports, clearErrorReports } from "../src/util/error-report.js";

test("reportError records unexpected errors and skips expected ENOENT", () => {
  clearErrorReports();
  const old = process.env.OUROBOROS_QUIET_ERRORS;
  process.env.OUROBOROS_QUIET_ERRORS = "1";
  try {
    reportError("t.missing", Object.assign(new Error("no such file"), { code: "ENOENT" }));
    assert.equal(recentErrorReports().length, 0, "ENOENT is expected for optional files");
    reportError("t.write", Object.assign(new Error("permission denied"), { code: "EACCES" }), { path: "x" });
    const r = recentErrorReports(5);
    assert.equal(r.length, 1);
    assert.equal(r[0].scope, "t.write");
    assert.equal(r[0].code, "EACCES");
    assert.match(r[0].message, /permission denied/);
    clearErrorReports();
    assert.equal(recentErrorReports().length, 0);
  } finally {
    if (old === undefined) delete process.env.OUROBOROS_QUIET_ERRORS; else process.env.OUROBOROS_QUIET_ERRORS = old;
  }
});
