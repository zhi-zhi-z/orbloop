// Empty-catch audit + ratchet. Counts truly empty `catch {}` / `catch (e) {}`
// blocks via the TypeScript AST and fails when the total grows above BASELINE.
// Intentional best-effort catches may stay, but new silent failures must be
// reported or removed explicitly.
import ts from "typescript";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SRC = join(ROOT, "src");
// v1.24: 65 → 1. The only remaining empty catch is reportError's own
// "reporting must never throw" guard in util/error-report.ts; everything else
// now surfaces via reportError(scope, err).
const BASELINE = 1;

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

const byFile = {};
let total = 0;
for (const file of walk(SRC)) {
  const text = readFileSync(file, "utf-8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let n = 0;
  const visit = (node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) n++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (n > 0) { byFile[relative(ROOT, file).replace(/\\/g, "/")] = n; total += n; }
}

const top = Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 12);
console.log(`empty-catch count: ${total} (baseline ${BASELINE})`);
console.log(top.map(([f, n]) => `  ${n.toString().padStart(3)}  ${f}`).join("\n"));
if (total > BASELINE) {
  console.error(`FAIL: empty catches increased by ${total - BASELINE}; report/log/surface errors or remove the catch instead of adding a new silent one.`);
  process.exit(1);
}
console.log("PASS: empty-catch ratchet holds.");
