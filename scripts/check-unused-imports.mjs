// Blocking check: unused imports must be zero (CI + local `npm run audit:imports`).
// Uses the TypeScript compiler with noUnusedLocals and reports only diagnostics
// located inside an import declaration (unused locals/functions are separate).
import ts from "typescript";
import { resolve, relative } from "node:path";

const configs = ["tsconfig.json", "tsconfig.tests.json"];
const seen = new Set();
const findings = [];

for (const cfg of configs) {
  const parsed = ts.parseJsonConfigFileContent(
    ts.readConfigFile(cfg, ts.sys.readFile).config,
    ts.sys,
    process.cwd(),
    { noUnusedLocals: true, noUnusedParameters: false },
    cfg,
  );
  for (const e of parsed.errors) {
    findings.push({ file: cfg, line: 0, col: 0, message: ts.flattenDiagnosticMessageText(e.messageText, " ") });
  }
  const program = ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    noEmit: true,
    noUnusedLocals: true,
    noUnusedParameters: false,
    incremental: false,
  });
  for (const d of ts.getPreEmitDiagnostics(program)) {
    if (!d.file || d.start === undefined || ![6133, 6192, 6196].includes(d.code)) continue;
    const token = ts.getTokenAtPosition(d.file, d.start);
    let p = token;
    while (p && !ts.isImportDeclaration(p)) p = p.parent;
    if (!p) continue;
    const file = resolve(d.file.fileName);
    const key = `${file}:${d.start}:${d.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const lc = d.file.getLineAndCharacterOfPosition(d.start);
    findings.push({
      file: relative(process.cwd(), file).replace(/\\/g, "/"),
      line: lc.line + 1,
      col: lc.character + 1,
      message: ts.flattenDiagnosticMessageText(d.messageText, " "),
    });
  }
}

if (findings.length > 0) {
  for (const f of findings) console.error(`${f.file}${f.line ? `:${f.line}:${f.col}` : ""}  ${f.message}`);
  console.error(`\nFAIL: ${findings.length} unused import(s). Remove them or run the TypeScript noUnusedLocals report.`);
  process.exitCode = 1;
} else {
  console.log("Unused-import check passed (0 unused imports in src + tests).");
}
