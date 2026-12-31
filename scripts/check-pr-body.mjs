// PR body shape check (zero dependencies).
//
// Deliberately narrow: three shape rules only, no wording/style policing.
//   1. a section heading matches `^##+ *(Verification|验证|测试)`
//   2. that section is non-empty once HTML comments are stripped
//   3. it contains at least one backtick, `npm run`, or a link
// Everything else in the body is free text (see .github/PULL_REQUEST_TEMPLATE.md).
//
// Headings inside fenced code blocks are ignored: a `## Verification` example in
// a fence is not a section, and a `# comment` line in a fence does not end one.
//
// Fork PRs never go red: a violation is an ::warning (the workflow leaves one
// reminder comment). Same-repo branches fail, so the author fixes the body. If
// the head repository is unknown (deleted fork, missing payload field) the body
// is treated as a fork's: an ambiguous origin must never red a stranger.
//
// Usage:
//   PR_BODY=... node scripts/check-pr-body.mjs
//   node scripts/check-pr-body.mjs --body-file body.md
//   node scripts/check-pr-body.mjs --pr-json pr.json    # gh pr view --json body
//   Get-Content body.md | node scripts/check-pr-body.mjs
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const HEADING_RE = /^##+ *(Verification|验证|测试)/i;
const LINK_RE = /\[[^\]]*\]\([^)]+\)|https?:\/\/\S+/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const MARKDOWN_HEADING_RE = /^(#{1,6})\s/;

// Windows editors and PowerShell redirection like to prepend a BOM.
const readText = (file) => readFileSync(file, "utf-8").replace(/^\uFEFF/, "");

function readBody() {
  const argv = process.argv.slice(2);
  const flagValue = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? null : argv[i + 1] ?? "";
  };

  const bodyFile = flagValue("--body-file");
  if (bodyFile !== null) {
    if (!existsSync(bodyFile)) die(`body file not found: ${bodyFile}`);
    return readText(bodyFile);
  }

  const prJson = flagValue("--pr-json");
  if (prJson !== null) {
    if (!existsSync(prJson)) die(`PR json not found: ${prJson}`);
    const parsed = JSON.parse(readText(prJson));
    return typeof parsed.body === "string" ? parsed.body : "";
  }

  if (typeof process.env.PR_BODY === "string") return process.env.PR_BODY;
  return readFileSync(0, "utf-8");
}

function die(message) {
  console.error(`FAIL: ${message}`);
  process.exit(2);
}

// Annotates every line with `headingLevel` (0 = not a heading) and `fenced`
// (inside or delimiting a ``` / ~~~ block). Fence state is tracked so heading-
// looking lines inside code are never treated as Markdown structure.
function scanLines(lines) {
  const scanned = [];
  let open = null; // { char, length } of the open fence
  for (const line of lines) {
    const fence = line.match(FENCE_RE);
    if (open) {
      const closes = fence && fence[1][0] === open.char && fence[1].length >= open.length;
      if (closes) open = null;
      scanned.push({ text: line, fenced: true, level: 0 });
      continue;
    }
    if (fence) {
      open = { char: fence[1][0], length: fence[1].length };
      scanned.push({ text: line, fenced: true, level: 0 });
      continue;
    }
    const heading = line.match(MARKDOWN_HEADING_RE);
    scanned.push({ text: line, fenced: false, level: heading ? heading[1].length : 0 });
  }
  return scanned;
}

// Returns the first matching section's heading and raw body, or null.
function findSection(lines) {
  const scanned = scanLines(lines);
  const start = scanned.findIndex((line) => !line.fenced && HEADING_RE.test(line.text));
  if (start === -1) return null;
  const level = scanned[start].level;
  let end = scanned.length;
  for (let i = start + 1; i < scanned.length; i++) {
    const line = scanned[i];
    if (!line.fenced && line.level > 0 && line.level <= level) {
      end = i;
      break;
    }
  }
  return {
    heading: scanned[start].text.trim(),
    body: scanned.slice(start + 1, end).map((line) => line.text).join("\n"),
  };
}

const stripComments = (text) => text.replace(/<!--[\s\S]*?-->/g, "");

function collectProblems(body) {
  const section = findSection(body.replace(/\r\n/g, "\n").split("\n"));
  if (!section) {
    return ["找不到验证段：需要一个 `## Verification` 标题（也接受 `## 验证` / `## 测试`）。"];
  }
  const text = stripComments(section.body).trim();
  if (text.length === 0) {
    return [`验证段「${section.heading}」去掉 HTML 注释后是空的：请写实际跑过的命令和结果，没跑的写原因。`];
  }
  if (!text.includes("`") && !/npm run/i.test(text) && !LINK_RE.test(text)) {
    return [`验证段「${section.heading}」没有可核对的内容：至少写一处反引号命令、\`npm run ...\` 或一个链接。`];
  }
  return [];
}

// `PR_HEAD_FORK` is the authoritative flag when present. Otherwise compare
// slugs; an empty head slug with a known base means "unknown origin", which is
// treated like a fork so an external contributor never sees a false red.
function detectFork(headRepo, baseRepo) {
  const headFlag = (process.env.PR_HEAD_FORK ?? "").trim().toLowerCase();
  if (headFlag === "true") return true;
  if (headRepo === "" && baseRepo !== "") return true;
  if (headRepo !== "" && baseRepo !== "") return headRepo !== baseRepo;
  return false; // local run: same-repo semantics
}

const body = readBody();
const problems = collectProblems(body);

const headRepo = (process.env.PR_HEAD_REPO ?? "").trim().toLowerCase();
const baseRepo = (process.env.PR_BASE_REPO ?? "").trim().toLowerCase();
const isFork = detectFork(headRepo, baseRepo);
const origin = isFork ? "fork / 来源未知（只警告）" : "同仓库分支（违反即失败）";
const repoSlug = baseRepo || headRepo || "(unknown)";

const summary = [
  "## PR 正文形状检查",
  "",
  `- 仓库：\`${repoSlug}\``,
  `- 分支来源：${origin}`,
  `- 结论：**${problems.length === 0 ? "通过" : "未通过"}**`,
];
if (problems.length > 0) {
  summary.push("");
  for (const p of problems) summary.push(`- ${p}`);
  summary.push("", "修法：在正文补一节 `## Verification`，写出实际跑过的命令和结果（没跑写原因）。");
}

for (const line of summary) console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) {
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n")}\n`, "utf-8");
  } catch {
    // The job summary is cosmetic; never let it change the verdict.
  }
}

const outFile = process.env.GITHUB_OUTPUT;
const setOutput = (key, value) => {
  if (!outFile) return;
  try {
    appendFileSync(outFile, `${key}=${value}\n`, "utf-8");
  } catch {
    // Same for step outputs.
  }
};

if (problems.length === 0) {
  setOutput("fork_reminder", "false");
  console.log("PASS: PR 正文有非空的验证段，且含命令或链接。");
  process.exit(0);
}

if (isFork) {
  for (const p of problems) {
    console.log(`::warning title=PR 正文缺少可核对的验证段::${p.replace(/\s*\n\s*/g, " ")}`);
  }
  setOutput("fork_reminder", "true");
  console.log("WARN: fork PR 正文不合形状，只警告，不给外部贡献者红灯。");
  process.exit(0);
}

for (const p of problems) {
  console.log(`::error title=PR 正文缺少可核对的验证段::${p.replace(/\s*\n\s*/g, " ")}`);
}
setOutput("fork_reminder", "false");
console.error(`FAIL: ${problems.join(" | ")}`);
process.exit(1);
