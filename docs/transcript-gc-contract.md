# Transcript & session-GC contract (P1 adversarial baseline)

Baseline commit: `19b29aa` (P0 complete). Scope: bounded transcript replay/resume and session-GC destructive paths. Full thread depth, metrics hardening and desktop UI are out of scope.

## 1. Transcript tail-window contract

- Replay reads the last `OUROBOROS_TRANSCRIPT_TAIL_BYTES` bytes (default **4MB**, min 256 bytes). It never loads head+tail with a middle gap.
- A window that starts **exactly after a newline** keeps that complete first line.
- A window that starts mid-line drops the partial first line and resumes at the next newline. UTF-8 is decoded only after a line boundary, so Chinese text is never cut into replacement characters.
- A window with no newline at all (one gigantic line) returns **0 events** and `truncated:true`; it never parses half a JSON object.
- `totalBytes`, `readBytes`, `omittedBytes`, `truncated` are reported by `readBounded()` / `resume`; `omittedBytes` ends exactly where the first kept line starts.
- `size == window` is a full read (`truncated:false`).
- Appending after a read is picked up by the next read; it can never make earlier returned events invalid.
- `readTranscriptSummary()` keeps its display-only strategy (>2MB: head 128KB + tail 128KB); thresholds are shared in `src/session/transcript-io.ts` (`2MB` large threshold, `128KB` summary edge, `4MB` replay tail).
- `TranscriptReader.count()` is exact for small files; for huge files it counts newline bytes in chunks and is approximate only for blank lines (valid transcripts contain none).

### Resume guarantees (P1)

- Truncated replay emits a `Transcript truncated: replayed the last … of … (…)` warning and prepends a `[Transcript truncated: …]` system marker.
- `resumeSession` returns a **self-consistent** history: no orphan `TOOL_RESULT` without a matching assistant tool call, and no assistant `tool_calls` without matching tool results. The same `sanitizeMessages` helper is shared with the live loop (`src/session/message-sanitize.ts`).
- A complete TOOL_CALL + TOOL_RESULT pair inside the window is preserved (including legacy synthetic pairing).
- An interrupted turn ending in tool_calls without results is returned as plain assistant content (tool_calls stripped).
- `task-tree` rebuilds with bounded replay and sets `transcriptTruncated` / `transcriptOmittedBytes` when truncated.

## 2. Session-GC contract

Policy (`garbageCollection` + `storage.maxSessionSizeBytes`):

- Never trashed: current session, live instances (heartbeat ≤90s, not exited), recently exited instances (≤5min grace), newest `keepRecentSessions` sessions.
- **Conservative protection**: an `instances/<id>.json` file that exists but cannot be parsed protects that session id (we cannot prove it is dead). A valid old exited record does **not** protect beyond the grace period.
- Eligible inactive sessions beyond the keep-recent floor are trashed when:
  - older than `sessionRetentionDays` (last file mtime), or
  - total sessions bytes exceed `maxTotalSessionBytes` (oldest eligible first).
- Trash:
  - moved atomically to `sessions/.trash/<sessionId>-<clock>`; name collisions get `-1`, `-2`, … and never overwrite an existing entry;
  - **trash TTL counts from the move time** (`utimesSync` to the GC clock after rename), not from the session's old mtime — an old session still gets the full `trashRetentionHours` recovery window;
  - recovery is manual: move the entry back from `.trash/`; there is no CLI restore command in P1;
  - entries older than `trashRetentionHours` are deleted at sweep start.
- Checkpoints: inactive or oversized sessions keep the newest `pruneCheckpointsKeep`; active under-cap sessions keep all.
- `maxSessionSizeBytes` is a warning/safety threshold: it triggers checkpoint pruning + a visible oversized warning; active transcripts are never truncated or deleted. Segment rotation is out of scope.
- Foreign directories (`sessions/` entries with no `meta.json`, `transcript.jsonl`, or `session-state.json`) are never treated as sessions.
- Symlinks/junctions are not followed; an external target behind a session link must remain intact.
- A second GC pass at the same clock is idempotent and does not double-move or early-delete trash.
- Future mtimes are not "old".
- **No hidden pins**: unfinished `session-state.json` (goal/todos) does not protect a session; paused workflows are in-memory only and are not persisted to sessions, so no workflow pin exists. Liveness, current session, recent-exit and keep-recent are the only protections.
- No global GC lock: concurrent GC relies on atomic rename and leaves a warning if a move fails; no data is deleted on rename failure.

## 3. P1 findings fixed

1. **Line-boundary tail** lost the first complete line when the window start landed exactly after a newline — fixed with a one-byte lookback at `startOffset - 1`.
2. **Resume orphan tool messages**: truncated tails starting at TOOL_RESULT (or ending in unresolved tool_calls) were returned raw and only cleaned by the REPL — shared sanitizer now makes `resumeSession` self-consistent.
3. **Trash TTL used preserved directory mtime**: an old session moved to trash could be deleted on the next sweep instead of keeping its 24h recovery window — trash target mtime is now set to the move time.
4. **Corrupt instance heartbeat**: a present-but-unreadable `instances/<id>.json` previously provided no protection — GC now protects that session id conservatively.

## 4. Test layers

| Layer | File |
|---|---|
| Tail boundary / UTF-8 / CRLF / threshold / append | `tests2/transcript-boundary-adversarial.test.ts` |
| Resume orphan / complete pair / unresolved tool_calls | `tests2/transcript-boundary-adversarial.test.ts` |
| Basic bounded reader / summary / task-tree flags | `tests2/transcript-bounded.test.ts` |
| GC policy / retention / checkpoints / trash TTL | `tests2/session-gc.test.ts` |
| GC corrupt heartbeat / links / collision / idempotency / move-time TTL / no-pin | `tests2/session-gc-adversarial.test.ts` |

## 5. Explicit non-goals

- Full thread depth (`traceId`/`parentId`/`depth` + trace budgets) is still not implemented.
- Transcript segment rotation / active-session hard cap is still deferred.
- GC CLI restore, pinned/preserved session metadata, global GC lock are deferred.
- Metrics malformed-field hardening is P2.
