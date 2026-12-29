// =============================================================================
// ui-log-redact — the ui log leaves the machine, so these cases pin the two
// promises the module makes: no credential survives, and the user's home path
// always reads the same no matter which shell spelled it.
// The last group pins the streaming contract instead of the rules: whatever the
// screen was written in, concatenating the pieces must equal redacting the whole
// text at once — a secret must not be able to straddle two writes.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  HOME_PLACEHOLDER,
  SECRET_PLACEHOLDER,
  UiLogRedactor,
  redactUiLogText,
} from "../src/observability/ui-log-redact.js";

const HOME = "C:\\Users\\张三";
const WANT_HOME_PATH = `${HOME_PLACEHOLDER}\\proj\\a.html`;

function redact(text: string): string {
  return redactUiLogText(text, { home: HOME });
}

/**
 * A Slack-shaped fixture, assembled at runtime: written out literally, GitHub
 * push protection reads the test file itself as a leaked credential.
 */
function slack(prefix: "a" | "b" | "p"): string {
  return `xox${prefix}-123456789012-abcdefghijklmn`;
}

test("credential shapes leave a fixed placeholder and nothing else", () => {
  const cases: Array<[string, string, string]> = [
    ["sk- key", `key=${"sk-" + "A1b2C3d4E5f6G7h8I9j0"}`, "key=sk-***"],
    ["sk- project key", `sk-proj-abcdefghijklmnopqrstuvwx`, "sk-***"],
    ["sk- too short to be a key", "sk-short", "sk-short"],
    ["github personal token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", SECRET_PLACEHOLDER],
    ["github fine-grained token", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop", SECRET_PLACEHOLDER],
    ["slack bot token", slack("b"), SECRET_PLACEHOLDER],
    ["slack app token", slack("p"), SECRET_PLACEHOLDER],
    ["aws access key id", "AKIAIOSFODNN7EXAMPLE", SECRET_PLACEHOLDER],
    ["bearer header", `Bearer ${"a".repeat(24)}`, "Bearer ***"],
    ["bearer too short to be a token", "Bearer abc", "Bearer abc"],
    ["authorization with a scheme", `Authorization: Bearer ${"b".repeat(24)}`, "Authorization: ***"],
    ["authorization raw value", "Authorization: abc123def456", "Authorization: ***"],
    ["credentials in a url", "https://user:tok3n@example.com/x", "https://***@example.com/x"],
  ];
  for (const [name, input, want] of cases) {
    assert.equal(redact(input), want, name);
  }
});

test("placeholders do not carry the original length", () => {
  const short = redact(`sk-${"a".repeat(16)}`);
  const long = redact(`sk-${"a".repeat(64)}`);
  assert.equal(short, long, "same placeholder whatever the key length");
  assert.equal(short.length, long.length);
  assert.equal(redact(`Authorization: ${"c".repeat(8)}`).length, redact(`Authorization: ${"c".repeat(80)}`).length);
});

test("one home directory, one spelling, whichever shell produced the path", () => {
  const spellings = [
    "C:\\Users\\张三\\proj\\a.html",
    "c:\\users\\张三\\proj\\a.html",
    "C:/Users/张三/proj/a.html",
    "c:/users/张三/proj/a.html",
    "C:\\Users/张三\\proj/a.html",
    "\\\\?\\C:\\Users\\张三\\proj\\a.html",
    "/c/Users/张三/proj/a.html",
    "/c/users/张三/proj/a.html",
    "/mnt/c/Users/张三/proj/a.html",
    "/mnt/c/users/张三/proj/a.html",
    "~\\proj\\a.html",
    "~/proj/a.html",
    "%USERPROFILE%\\proj\\a.html",
    "%userprofile%/proj/a.html",
  ];
  for (const path of spellings) {
    assert.equal(redact(`see ${path} now`), `see ${WANT_HOME_PATH} now`, path);
  }
});

test("only the home directory is touched: no other user, e-mail or IP", () => {
  const untouched = [
    "C:\\Users\\张三丰\\proj\\a.html", // longer user name that starts the same
    "C:\\Users\\李四\\proj\\a.html",
    "D:\\Users\\张三\\proj\\a.html", // another drive
    "~zhang/proj/a.html", // another user's home
    "zhang@example.com",
    "192.168.1.10",
  ];
  for (const text of untouched) {
    assert.equal(redact(text), text, text);
  }
});

test("ANSI escapes survive: they are the evidence of what the screen looked like", () => {
  const input = `\u001b[31mC:\\Users\\张三\\proj\\a.html\u001b[0m ok`;
  assert.equal(redact(input), `\u001b[31m${WANT_HOME_PATH}\u001b[0m ok`);
});

test("redaction is idempotent", () => {
  const input = `token sk-${"d".repeat(24)} at C:\\Users\\张三\\proj and https://u:p@h/x`;
  const once = redact(input);
  assert.equal(redact(once), once);
});

test("a key split across two writes never lands in either piece", () => {
  const body = "A1b2C3d4E5f6G7h8I9j0K1l2";
  const r = new UiLogRedactor({ home: HOME });
  const first = r.push("token: sk-");
  const second = r.push(body);
  const rest = r.end();
  assert.equal(first.includes("sk-"), false, "the marker must not be written on its own");
  assert.equal(second.includes(body), false, "the body must not survive the split");
  assert.equal(rest.includes(body), false);
  assert.equal(`${first}${second}${rest}`, `token: sk-${SECRET_PLACEHOLDER}`);
});

test("streaming equals whole-text redaction at every possible split point", () => {
  const samples = [
    `key=sk-${"A1b2C3d4E5f6G7h8I9j0"}`,
    `ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
    `Authorization: Bearer ${"a".repeat(24)} ok`,
    `Authorization: abc123def456`,
    `Bearer ${"b".repeat(24)}`,
    slack("b"),
    slack("a"),
    `AKIAIOSFODNN7EXAMPLE`,
    `https://user:tok3n@example.com/x`,
    `fetch https://user:pass@host/a?b=1 then stop`,
    `see C:\\Users\\张三\\proj\\a.html now`,
    `see c:/users/张三/proj/a.html now`,
    `see \\\\?\\C:\\Users\\张三\\proj\\a.html now`,
    `see /mnt/c/Users/张三/proj/a.html now`,
    `see /c/Users/张三/proj/a.html now`,
    `see ~/proj/a.html and %USERPROFILE%\\proj\\a.html now`,
    `\u001b[31mC:\\Users\\张三\\a\u001b[0m`,
  ];
  for (const sample of samples) {
    const whole = redact(sample);
    for (let at = 0; at <= sample.length; at++) {
      const r = new UiLogRedactor({ home: HOME });
      const out = r.push(sample.slice(0, at)) + r.push(sample.slice(at)) + r.end();
      assert.equal(out, whole, `split at ${at}: ${JSON.stringify(sample)}`);
    }
  }
});

test("the same guarantee holds for many small writes (every byte its own write)", () => {
  const sample = `token sk-${"e".repeat(24)} at C:\\Users\\张三\\proj\\a.html`;
  const r = new UiLogRedactor({ home: HOME });
  let out = "";
  for (const ch of sample) out += r.push(ch);
  out += r.end();
  assert.equal(out, redact(sample));
  assert.equal(out.includes("e".repeat(24)), false);
  assert.equal(out.includes("张三"), false);
});
