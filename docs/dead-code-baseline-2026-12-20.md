# Dead-code cleanup — 2026-12-20 (closed in v1.6.0)

Tool: `npm run dead:check` → `knip --no-progress` using checked-in `knip.json`
(entries: engine/wechat-bot/scripts + tests2 + tests; project: src/tests2/tests;
`ignoreBinaries: ["cloudflared"]` because it is an optional external tool used by repl).
`npx --yes knip --no-progress --include files,exports` was the initial baseline.

## Baseline (v1.5.0) → cleanup (v1.6.0)

| Finding | Baseline | After |
|---|---:|---:|
| Unused files | 6 (701 lines) | **0** |
| Unused value exports | 45 | **0** |
| Unused exported types/interfaces | 120 | **0** |
| Unused devDependencies | 1 (`@types/figlet`) | **0** |
| Unlisted binaries | 1 (`cloudflared`) | configured ignore |

### Deleted unused files (6, 701 lines)
- `src/agents/context.ts` (110), `src/budget/enforcer.ts` (154), `src/context/messages.ts` (126), `src/llm/message-converter.ts` (91), `src/renderer/ansi.ts` (132), `src/types/renderer.ts` (88).

### Export cleanup
- Removed `export` from 45 unused value exports and 120 unused type/interface exports (some names appeared multiple times; one `SkillAdapter` export was restored because adapters import it).
- No public value implementation was deleted beyond the 6 unused files; helpers that are still used internally remain private. Review if a future consumer needs them: re-export intentionally.
- Removed `@types/figlet` (figlet ships its own declarations; dynamic import still typechecks).
- `knip.json` checked in; `package.json` script `dead:check`; CI `test.yml` runs it as an **advisory** step (`continue-on-error: true`) so drift is visible without blocking builds.

## Follow-up
- The earlier user-reported "119 exports / 7 modules / ~780 lines" maps to this knip class: 120 unused type exports were the bulk; 6 files/701 lines were unused files with the configured entries (a 7th/780 depends on entry config).
- Keep dead:check advisory until a full release cycle is clean; then decide whether to make it blocking.
