// Explicit-any audit + ratchet (equivalent to ESLint @typescript-eslint/no-explicit-any).
//
// This repo intentionally has no full ESLint stack. This zero-dependency script
// uses the TypeScript AST (AnyKeyword nodes) so annotations, assertions,
// generics and arrays are counted uniformly. Existing explicit-any occurrences
// are a known, baselined warning; any NEW occurrence (per file or total) fails.
// `node scripts/check-explicit-any.mjs --update-baseline` rewrites the baseline
// when debt is intentionally paid down (ratchet only downward).
import ts from "typescript";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SRC = join(ROOT, "src");
const BASELINE_FILE = join(ROOT, "scripts", "any-baseline.json");

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const counts = {};
let total = 0;
for (const file of walk(SRC)) {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf-8"), ts.ScriptTarget.Latest, true);
  let n = 0;
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) n++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (n > 0) {
    counts[relative(ROOT, file).replace(/\\/g, "/")] = n;
    total += n;
  }
}

const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
const top = Object.entries(sorted).sort((a, b) => b[1] - a[1]).slice(0, 10);

if (process.argv.includes("--update-baseline")) {
  const payload = { version: 1, rule: "no-explicit-any (AST AnyKeyword)", total, files: sorted };
  writeFileSync(BASELINE_FILE, JSON.stringify(payload, null, 2) + "\n", "utf-8");
  console.log(`wrote explicit-any baseline: ${total} occurrences in ${Object.keys(sorted).length} files -> ${relative(ROOT, BASELINE_FILE)}`);
  process.exit(0);
}

if (!existsSync(BASELINE_FILE)) {
  console.error(`FAIL: missing ${relative(ROOT, BASELINE_FILE)}; run node scripts/check-explicit-any.mjs --update-baseline`);
  process.exit(1);
}
const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf-8"));
const baseFiles = baseline.files ?? {};
const regressions = [];
for (const [file, n] of Object.entries(sorted)) {
  const allowed = baseFiles[file] ?? 0;
  if (n > allowed) regressions.push(`${file}: ${allowed} -> ${n} (+${n - allowed})`);
}
const baseTotal = Number(baseline.total ?? 0);
console.log(`explicit-any (no-explicit-any equivalent): ${total} occurrences in ${Object.keys(sorted).length} files; baseline ${baseTotal}`);
console.log(top.map(([f, n]) => `  ${String(n).padStart(3)}  ${f}`).join("\n"));
if (regressions.length > 0 || total > baseTotal) {
  console.error(`FAIL: explicit-any regressed (total ${total}, baseline ${baseTotal}).`);
  for (const r of regressions) console.error(`  + ${r}`);
  console.error("Use concrete types or update the baseline deliberately (`--update-baseline`) only after review.");
  process.exit(1);
}
if (total < baseTotal) {
  console.log(`WARN: explicit-any debt decreased by ${baseTotal - total}; lock in the improvement with --update-baseline.`);
} else {
  console.log("WARN: existing explicit-any debt is baselined (warn-equivalent); no new occurrences allowed.");
}
console.log("PASS: explicit-any ratchet holds.");
