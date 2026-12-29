// Terminal rendering primitives (pure string builders; no state or I/O).
// Extracted from src/repl.ts so the composition root only wires/logs.
export const A = { R: "\x1b[0m", B: "\x1b[1m", D: "\x1b[2m", r: "\x1b[31m", g: "\x1b[32m", y: "\x1b[33m", bl: "\x1b[34m", m: "\x1b[35m", c: "\x1b[36m", w: "\x1b[37m", dim: "\x1b[90m" };

const SOURCE_COLORS: Record<string, string> = { builtin: "\x1b[35m", "claude-code": "\x1b[36m", openclaw: "\x1b[33m", mcp: "\x1b[32m", generated: "\x1b[34m" };
const AGENT_ICONS: Record<string, string> = { Coordinator: "◎", Worker: "○", Specialist: "☆", ToolAgent: "▪" };

export function agentBadge(agentId: string, agentType: string): string {
  const parts = agentId.split(":"); const source = parts[0] ?? "unknown"; const name = parts.slice(1, -1).join(":") || parts[0] || "agent";
  const color = SOURCE_COLORS[source] ?? "\x1b[37m"; const icon = AGENT_ICONS[agentType] ?? "○";
  return `${color}${icon} [${source}:${name}]\x1b[0m`;
}

export interface ActiveAgentView { id: string; type: string; task: string; startedAt: number; tokens: number }
export function renderAgentPanel(agents: readonly ActiveAgentView[], now: number = Date.now()): string {
  if (agents.length === 0) return "";
  let out = `\n${A.D}┌─ Active Agents ─────────────────────────────${A.R}\n`;
  for (const a of agents) {
    const badge = agentBadge(a.id, a.type);
    const elapsed = Math.round((now - a.startedAt) / 1000);
    out += `  ${badge} ${A.D}${a.task.slice(0, 50)}${A.R} ${A.dim}${elapsed}s ${a.tokens}tok${A.R}\n`;
  }
  out += `${A.D}└──────────────────────────────────────────────${A.R}`;
  return out;
}

/** Box lines for one tool call (same bytes as the old serial ACT loop). */
export function renderToolInBox(fqn: string, args: unknown, columns: number = process.stdout.columns || 80): string[] {
  const W = (columns || 80) - 4;
  const boxTop = `  ${A.dim}╭${"─".repeat(W)}╮${A.R}`;
  const boxLine = (s: string) => `  ${A.dim}│${A.R} ${s}${" ".repeat(Math.max(0, W - s.replace(/\x1b\[[0-9;]*m/g, "").length - 1))}${A.dim}│${A.R}`;
  const keyArgs = JSON.stringify(args);
  const name = fqn.replace(/:/g, "_");
  return [boxTop, boxLine(`${A.w}${name}${A.R} ${A.D}${keyArgs.slice(0, W - fqn.length - 10)}${A.R}`)];
}

export function renderToolOutBox(fqn: string, r: { success?: boolean; output?: string; error?: string }): string[] {
  const out: string[] = [];
  const icon = r.success ? A.g + "✓" : A.r + "✗";
  const isEdit = fqn.includes(":edit") && r.success;
  if (isEdit && r.output?.includes("Old:") && r.output?.includes("New:")) {
    const oldM = r.output.match(/Old:\s*(.+?)(?:\n|$)/);
    const newM = r.output.match(/New:\s*(.+?)(?:\n|$)/);
    const oldText = oldM?.[1]?.trim() || "";
    const newText = newM?.[1]?.trim() || "";
    out.push(`  ${icon} ${A.D}edit:${A.R}`);
    if (oldText) out.push(`  ${A.r}- ${oldText.slice(0, 120)}${A.R}`);
    if (newText) out.push(`  ${A.g}+ ${newText.slice(0, 120)}${A.R}`);
  } else {
    const isRead = fqn.includes(":read") || fqn.includes(":cat");
    if (isRead && r.success) {
      const lines = (r.output || "").split("\n").slice(0, 3);
      out.push(`${icon} OUT ${A.D}${lines.join("\\n ").slice(0, 200)}${A.R}`);
    } else {
      const resultText = (r.success ? r.output : (r.output || r.error || "unknown"))?.replace(/\n/g, " ").slice(0, 300) ?? "";
      out.push(`${icon} OUT ${A.D}${resultText}${A.R}`);
    }
  }
  return out;
}

export interface TodoView { status: string; content: string }
export function renderTodoPanel(todos: readonly TodoView[]): string {
  if (todos.length === 0) return "";
  const done = todos.filter((t) => t.status === "completed").length;
  return `\n${A.D}┌─ Todos [${done}/${todos.length}] ──────────────────────────────${A.R}\n` +
    todos.map((t) => { const icon = t.status === "completed" ? `${A.g}✓${A.R}` : t.status === "in_progress" ? `${A.y}◉${A.R}` : t.status === "cancelled" ? `${A.dim}✗${A.R}` : `${A.dim}○${A.R}`; return `  ${icon} ${t.status === "completed" ? A.dim : ""}${t.content}${A.R}`; }).join("\n") +
    `\n${A.D}└──────────────────────────────────────────────────${A.R}`;
}

/**
 * Right-aligned idle status bar; non-idle states emit nothing (blackboard sync
 * stays in repl). `notice` is the optional trailing hint (currently the
 * background update check) — it rides on a line that is already being drawn at
 * idle instead of interrupting whatever the user is typing.
 */
export function renderStatusBar(
  ctxUsage: number,
  columns: number = process.stdout.columns || 80,
  notice?: string,
): string {
  const f = Math.floor(ctxUsage * 10);
  const bar = `${ctxUsage > 0.9 ? A.r : ctxUsage > 0.8 ? A.y : A.g}${"█".repeat(f)}${A.dim}${"░".repeat(10 - f)}${A.R}`;
  const extra = notice ? ` ${A.y}${notice}${A.R}` : "";
  const text = `${A.m}${A.B}◎${A.R} ${A.D}[idle]${A.R} ${bar}${extra}`;
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const w = columns || 80;
  const pad = Math.max(0, w - plain.length - 1);
  return `${" ".repeat(pad)}${text}`;
}
