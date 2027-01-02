import { reportError } from "../util/error-report.js";

// =============================================================================
// Session Resume — Rebuild session state from transcript (Phase 4)
// =============================================================================

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { scrubProxyEnv } from "../security/proxy-env.js";
import type { FormattedMessage } from "../types/messages.js";
import { TranscriptReader } from "./transcript-reader.js";
import { sanitizeMessages } from "./message-sanitize.js";

export interface ResumeResult {
  success: boolean;
  sessionId: string;
  messages: FormattedMessage[];
  sharedState: Record<string, unknown>;
  externalChanges: string[];
  warnings: string[];
  error?: string;
}

/**
 * Resume a previously ended session from disk.
 * Replays transcript to rebuild messages. Checks for external file changes.
 */
/** `git diff` in a non-git directory is expected (the session may be a plain
 *  folder), not an operational error worth reporting every resume. */
function isNotGitRepositoryError(err: unknown): boolean {
  const e = err as { status?: unknown; stderr?: unknown; message?: unknown } | null;
  // git returns 128 on Linux/macOS and 129 (usage text) on some Windows builds.
  if (!e) return false;
  const stderr = typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : String(e.stderr ?? "");
  const text = `${stderr} ${String(e.message ?? "")}`;
  return /not a git repository|not a git work tree|not a git directory/i.test(text);
}

export function resumeSession(
  sessionId: string,
  sessionsDir: string,
  workDir: string,
): ResumeResult {
  const sessionDir = join(sessionsDir, sessionId);
  const transcriptPath = join(sessionDir, "transcript.jsonl");
  const metaPath = join(sessionDir, "meta.json");

  if (!existsSync(sessionDir)) {
    return {
      success: false, sessionId, messages: [], sharedState: {},
      externalChanges: [], warnings: [],
      error: `Session directory not found: ${sessionDir}`,
    };
  }

  // Load metadata
  let meta: any = {};
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf-8"));
  } catch  (__orbloopErr) { reportError("session.resume", __orbloopErr);  /* continue */ }

  // Replay transcript to rebuild messages (bounded to the tail window for huge
  // transcripts; truncation is surfaced below instead of pretending it is full).
  const reader = new TranscriptReader(transcriptPath);
  const transcriptRead = reader.readBounded();
  const events = transcriptRead.events;
  const messages: FormattedMessage[] = [];
  const sharedState: Record<string, unknown> = {};
  // Tool calls the current LLM turn emitted, collected from TOOL_CALL events.
  // The transcript orders them TOOL_CALL(s) → LLM_RESPONSE_COMPLETE → TOOL_RESULT(s),
  // so they're attached to the assistant message when the turn closes, exactly
  // mirroring how queryLoop builds `toolCalls` for the live conversation.
  let pendingToolCalls: FormattedMessage["toolCalls"] = [];
  let lastAssistantIndex = -1; // index of the most recent assistant in `messages`

  for (const event of events) {
    switch (event.type) {
      case "USER_INPUT":
        messages.push({
          role: "user",
          content: (event.payload as any).text ?? "",
        });
        break;
      case "LLM_RESPONSE_COMPLETE": {
        const fullText = (event.payload as any).fullText ?? "";
        const toolCalls = pendingToolCalls.length > 0 ? pendingToolCalls : undefined;
        // usage is persisted in the transcript payload so the desktop keeps the
        // per-message token footer across renames / restarts.
        const usage = (event.payload as any).usage;
        messages.push({ role: "assistant", content: fullText, ...(usage ? { usage } : {}), ...(toolCalls ? { toolCalls } : {}) });
        lastAssistantIndex = messages.length - 1;
        pendingToolCalls = [];
        break;
      }
      case "TOOL_CALL": {
        const tc = event.payload as any;
        pendingToolCalls.push({
          id: String(tc.id),
          type: "function",
          function: {
            name: String(tc.name ?? "tool").replace(/:/g, "_"),
            arguments: tc.args ? JSON.stringify(tc.args) : "{}",
          },
        });
        break;
      }
      case "TOOL_RESULT": {
        const tp = event.payload as any;
        messages.push({
          role: "tool",
          content: tp.output ?? "",
          toolCallId: tp.toolCallId,
          toolName: tp.name ?? tp.fqn,
          fqn: tp.fqn,
          success: tp.success,
        });
        // Legacy transcripts (predating TOOL_CALL logging) carry no TOOL_CALL
        // events, so the assistant above has no toolCalls. Attach a synthetic
        // one from the TOOL_RESULT so sanitizeMessages can pair the tool message
        // instead of dropping it — otherwise the tool stream vanishes on resume.
        if (lastAssistantIndex >= 0) {
          const lastAsst = messages[lastAssistantIndex];
          if (!(lastAsst.toolCalls ?? []).some((c: any) => c.id === tp.toolCallId)) {
            lastAsst.toolCalls = [
              ...(lastAsst.toolCalls ?? []),
              {
                id: String(tp.toolCallId),
                type: "function" as const,
                function: {
                  name: String(tp.name ?? tp.fqn ?? "tool").replace(/:/g, "_"),
                  arguments: "{}",
                },
              },
            ];
          }
        }
        break;
      }
      case "SHARED_STATE_CHANGED":
        const ssePayload = event.payload as any;
        sharedState[ssePayload.key] = ssePayload.newValue;
        break;
      case "STATE_CHANGE":
        const scPayload = event.payload as any;
        if (scPayload.current === "rewound") {
          messages.push({
            role: "system",
            content: `[Session rewound: ${scPayload.reason}]`,
          });
        }
        break;
    }
  }

  // Check for external file changes since last session
  const externalChanges: string[] = [];
  const warnings: string[] = [];

  if (transcriptRead.truncated) {
    const fmtBytes = (n: number): string => n >= 1048576 ? `${(n / 1048576).toFixed(2)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`;
    warnings.push(
      `Transcript truncated: replayed the last ${fmtBytes(transcriptRead.readBytes)} of ${fmtBytes(transcriptRead.totalBytes)} (${fmtBytes(transcriptRead.omittedBytes)} omitted).`,
    );
    messages.unshift({
      role: "system",
      content: `[Transcript truncated: only the last ${fmtBytes(transcriptRead.readBytes)} of ${fmtBytes(transcriptRead.totalBytes)} was replayed; earlier history was omitted.]`,
    });
  }

  try {
    const diffOutput = execSync("git diff --name-only", {
      cwd: workDir,
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"], // capture git usage; do not spam the terminal
      env: scrubProxyEnv(),
    });
    const changedFiles = diffOutput.trim().split("\n").filter(Boolean);
    if (changedFiles.length > 0) {
      externalChanges.push(...changedFiles);
      warnings.push(
        `External changes detected since last session: ${changedFiles.length} file(s) modified.`,
      );
    }
  } catch (e) {
    // Not a git repo is expected for plain folders (no stderr spam); git
    // unavailable (ENOENT) is filtered by reportError; other failures still report.
    if (!isNotGitRepositoryError(e)) reportError("session.resume", e);
  }

  return {
    success: true,
    sessionId,
    // A truncated tail can begin mid-tool interaction. Return a self-consistent
    // history (no orphan TOOL_RESULT / unresolved tool_calls) so every caller —
    // not just the REPL — gets valid messages.
    messages: sanitizeMessages(messages),
    sharedState,
    externalChanges,
    warnings,
  };
}
