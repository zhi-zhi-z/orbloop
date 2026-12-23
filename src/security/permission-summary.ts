// Human-readable, safe permission summaries for the desktop consent dialog.
//
// A raw `{tool, args}` blob is not "看得清": this module turns the tool call
// into a title, risk/caution reason, primary target, escaped/redacted details
// and a bounded preview (command or edit excerpt). It never throws, never
// executes anything, and applies redactSecrets() to every displayed string.
import { redactSecrets } from "./redact.js";
import { reportError } from "../util/error-report.js";

type PermissionRisk = "dangerous" | "caution";

interface PermissionDetail {
  label: string;
  value: string;
}

export interface PermissionSummary {
  tool: string;
  title: string;
  risk: PermissionRisk;
  summary: string;
  target: string;
  details: PermissionDetail[];
  preview: string | null;
  caution: string | null;
  explicitOnly: boolean;
  truncated: boolean;
  redacted: boolean;
}

export interface PermissionSummaryOptions {
  explicitOnly?: boolean;
  maxTargetChars?: number;
  maxPreviewChars?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, max = 240): { text: string; redacted: boolean; truncated: boolean } {
  const raw = typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
  let out = raw;
  try { out = redactSecrets(raw); } catch (e) { reportError("security.permission-summary", e); }
  const redacted = out !== raw;
  const truncated = out.length > max;
  if (truncated) out = out.slice(0, max) + "…";
  return { text: out, redacted, truncated };
}

function toolBareName(toolName: string): string {
  return String(toolName || "tool").replace(/^ouroboros[_:]/i, "").replace(/^mcp[_:]/i, "mcp:").trim();
}

function simpleArgsSummary(args: Record<string, unknown>, max = 400): { text: string; redacted: boolean; truncated: boolean } {
  let raw: string;
  try { raw = JSON.stringify(args, null, 2) ?? "{}"; } catch { raw = String(args); }
  return text(raw, max);
}

function composePreview(oldText: unknown, newText: unknown, max: number): { preview: string; truncated: boolean; redacted: boolean } {
  const a = text(oldText, Math.max(60, Math.floor(max / 2)));
  const b = text(newText, Math.max(60, Math.floor(max / 2)));
  const lines: string[] = [];
  for (const line of a.text.split(/\r?\n/)) lines.push(`- ${line}`);
  for (const line of b.text.split(/\r?\n/)) lines.push(`+ ${line}`);
  let preview = lines.join("\n");
  const truncated = a.truncated || b.truncated || preview.length > max;
  if (preview.length > max) preview = preview.slice(0, max) + "…";
  return { preview, truncated, redacted: a.redacted || b.redacted };
}

function fallback(toolName: string, caution: string | undefined, explicitOnly: boolean): PermissionSummary {
  return {
    tool: String(toolName || "tool"), title: `Run ${String(toolName || "tool")}`, risk: caution ? "caution" : "dangerous",
    summary: `Permission requested for ${String(toolName || "tool")}`, target: "",
    details: [], preview: null, caution: caution ? String(caution) : null, explicitOnly,
    truncated: false, redacted: false,
  };
}

export function summarizePermission(toolName: string, args: unknown, caution?: string, opts: PermissionSummaryOptions = {}): PermissionSummary {
  try {
    const a = asRecord(args);
    const bare = toolBareName(toolName);
    const explicitOnly = !!opts.explicitOnly;
    const maxPreview = Math.max(120, opts.maxPreviewChars ?? 900);
    const maxTarget = Math.max(80, opts.maxTargetChars ?? 220);
    let title = `Run tool: ${bare || "tool"}`;
    let targetRaw: unknown = a.command ?? a.path ?? a.url ?? a.query ?? a.message ?? "";
    let details: PermissionDetail[] = [];
    let preview: string | null = null;
    let truncated = false;
    let redacted = false;
    const add = (label: string, value: unknown, max = 220): void => {
      const t = text(value, max);
      redacted = redacted || t.redacted;
      truncated = truncated || t.truncated;
      details.push({ label, value: t.text });
    };

    if (/(^|[_:])bash$/i.test(bare) || /(^|[_:])bash$/i.test(toolName)) {
      title = "Run shell command";
      targetRaw = a.command;
      const cmd = text(a.command, maxPreview);
      preview = cmd.text; truncated = truncated || cmd.truncated; redacted = redacted || cmd.redacted;
      details = [];
      if (a.cwd !== undefined) add("Working directory", a.cwd);
      if (a.description !== undefined) add("Model description", a.description);
      if (a.timeout !== undefined) add("Timeout (ms)", a.timeout);
    } else if (/(^|[_:])write$/i.test(bare)) {
      title = a.append === true ? "Append to file" : "Write file";
      targetRaw = a.path;
      const content = text(a.content, maxPreview);
      preview = content.text; truncated = truncated || content.truncated; redacted = redacted || content.redacted;
      details = [];
      add("Path", a.path);
      add("Content size", `${typeof a.content === "string" ? a.content.length : 0} chars`);
      if (a.append !== undefined) add("Append", a.append === true ? "yes" : "no");
    } else if (/(^|[_:])edit$/i.test(bare)) {
      title = "Edit file";
      targetRaw = a.path;
      details = [];
      add("Path", a.path);
      if (a.mode !== undefined) add("Mode", a.mode);
      if (a.startLine !== undefined || a.endLine !== undefined) add("Lines", `${a.startLine ?? "?"}–${a.endLine ?? "?"}`);
      const pv = composePreview(a.oldString, a.newString, maxPreview);
      preview = pv.preview; truncated = truncated || pv.truncated; redacted = redacted || pv.redacted;
    } else if (/(^|[_:])rm$/i.test(bare)) {
      title = a.recursive === true ? "Recursively delete path" : "Delete path";
      targetRaw = a.path;
      details = [];
      add("Path", a.path);
      if (a.recursive !== undefined) add("Recursive", a.recursive === true ? "yes" : "no");
    } else if (/(^|[_:])mkdir$/i.test(bare)) {
      title = "Create directory";
      targetRaw = a.path;
      details = [];
      add("Path", a.path);
    } else if (/(^|[_:])webfetch$/i.test(bare)) {
      title = "Fetch web page";
      targetRaw = a.url;
      if (a.method !== undefined) add("Method", a.method);
    } else if (/(^|[_:])websearch$/i.test(bare)) {
      title = "Web search";
      targetRaw = a.query;
    } else if (/^mcp:/i.test(bare)) {
      title = `Call MCP tool: ${bare.slice(4)}`;
      targetRaw = bare;
      const s = simpleArgsSummary(a);
      preview = s.text; truncated = truncated || s.truncated; redacted = redacted || s.redacted;
    } else if (!targetRaw) {
      targetRaw = a;
    }

    if (!details.length) {
      for (const [key, value] of Object.entries(a)) {
        if (key === "command" || key === "path" || key === "content" || key === "newString" || key === "oldString") continue;
        add(key, value, 180);
        if (details.length >= 8) break;
      }
      if (!details.length && !preview) {
        const s = simpleArgsSummary(a);
        preview = s.text; truncated = truncated || s.truncated; redacted = redacted || s.redacted;
      }
    }

    const target = text(targetRaw, maxTarget);
    redacted = redacted || target.redacted;
    truncated = truncated || target.truncated;
    const cautionText = caution ? text(caution, 300) : null;
    if (cautionText) { redacted = redacted || cautionText.redacted; truncated = truncated || cautionText.truncated; }
    const risk: PermissionRisk = cautionText ? "caution" : "dangerous";
    const summary = target.text
      ? `${title}: ${target.text.replace(/\s+/g, " ").slice(0, 120)}`
      : title;
    return {
      tool: String(toolName || "tool"), title, risk, summary,
      target: target.text, details, preview,
      caution: cautionText ? cautionText.text : null,
      explicitOnly, truncated, redacted,
    };
  } catch (e) {
    reportError("security.permission-summary", e);
    return fallback(toolName, caution, !!opts.explicitOnly);
  }
}
