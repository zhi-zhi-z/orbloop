# Dead-code baseline — 2026-12-20 (v1.5.0)

Tool: `npx --yes knip --no-progress --include files,exports` with `knip.json`
(entries: repl/engine/wechat-bot/scripts + tests2 + tests; project: src/tests2/tests).
Run without a config marks all tests as unused; the checked-in config is the
reproducible baseline.

Result: **6 unused files (701 lines)** and **45 unused exports** in `src/`.

## Unused files (6, 701 lines)

- `src/agents/context.ts` (110)
- `src/budget/enforcer.ts` (154)
- `src/context/messages.ts` (126)
- `src/llm/message-converter.ts` (91)
- `src/renderer/ansi.ts` (132)
- `src/types/renderer.ts` (88)

## Unused exports (45, selected groups)

- `src/wechat/api-client.ts` (10): getAccessToken, uploadImage, sendVoice, sendVideo, sendNews, sendTextCard, sendTemplateCard, getUserInfo/...
- `src/recipes/*` (8): analyzeTurn/AUTO_MARKER/recipeNameFrom/generateDraftFromExecution/parseSessionRecipes/planSessionRecipe/emitSessionRecipeYAML
- `src/terminal/detector.ts` (5): refreshDimensions/onResize/getCapabilities/buildResizeEvent
- `src/tools/namespaces.ts` (5): parseFQN/buildFQN/KNOWN_NAMESPACES/isKnownNamespace
- `src/types/agents.ts` (4): agentIdToString/parseAgentId/DEFAULT_TOOL_AGENT_BUDGET (budget), etc.
- Others: `validateDelegationTools` (agents/contract), `CROSS_GROUP_TOOLS`, compress/metrics constants, `sanitizeString`, `sanitizeToolName`, `getInjectionMode`, `canonicalPath` (used internally; exported only), `resetFileIndexForTest`, `getReplayTailBytes`, `realFs`, `redactSecrets` (filesystem), etc.

## Decision

- **No deletions in v1.5.0**: knip only sees static imports; a few exports may be
  intentional API/test hooks or dynamic/plugin entrypoints. Review each group
  before deleting; keep public API/dynamic entries or annotate `@public`.
- Next cleanup batch: delete 6 unused files after confirming no external
  consumers; remove/trim the 45 exports; keep `knip.json` and add an advisory
  CI report (`continue-on-error`) until baseline reaches zero.
- Note: the earlier user-reported "119 exports / 7 modules / ~780 lines" was not
  reproduced as-is; this configured baseline is 45 exports / 6 files / 701 lines.
  Numbers depend on entry configuration (tests as entries reduce false positives).
