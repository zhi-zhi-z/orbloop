import { reportError } from "../util/error-report.js";

// =============================================================================
// Inbox — cross-instance message passing via the filesystem
// Messages land in ~/.ouroboros/instances/<target>/inbox/<uuid>.json.
// Three message types:
//   note  — fire-and-forget, surfaced to the LLM once (stamped readAt) via the
//           system prompt on the next query.
//   ask   — a question expecting a reply. Owned by the background Responder:
//           it claims (marks read) the ask, answers, and writes a `reply` back.
//   reply — the answer to an ask, matched by `thread`. Consumed by the asker's
//           blocking awaitReply().
// Device-agnostic `from` block keeps the format forward-compatible (device → hub).
// =============================================================================

import { readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { dataPath } from "../data-home.js";
import { randomUUID } from "node:crypto";

export interface InboxSender { sessionId: string; name: string; device: string }

export type InboxMessageType = "note" | "ask" | "reply";

/**
 * Workflow kind of a group message (design v2):
 *  - task     : asks the recipient to do work (wakes, default for legacy notes)
 *  - question : expects an answer (wakes)
 *  - result   : delivered work product (wakes the lead once)
 *  - status   : progress/heartbeat (does NOT wake; shown as background activity)
 *  - chat     : social/no-op (does NOT wake; dropped from the work timeline)
 */
export type InboxKind = "task" | "status" | "result" | "question" | "chat";

/** Legacy messages have no kind: treat them as task so upgrades never stop work. */
export function noteKind(m: { kind?: InboxKind | string } | null | undefined): InboxKind {
  const k = String(m?.kind ?? "").trim().toLowerCase();
  if (k === "status" || k === "result" || k === "question" || k === "chat" || k === "task") return k;
  return "task";
}

/** status/chat are observability only — they must not wake another LLM turn. */
export function noteWakes(m: { kind?: InboxKind | string } | null | undefined): boolean {
  const k = noteKind(m);
  return k !== "status" && k !== "chat";
}

/** chat is conversation-only noise: even a waking turn drops it from the prompt.
 *  status/result/task/question stay visible (with a [kind] label). */
export function noteSurfaced(m: { kind?: InboxKind | string } | null | undefined): boolean {
  return noteKind(m) !== "chat";
}

export interface InboxMessage {
  id: string;
  from: InboxSender;
  to: string;
  /** undefined = "note" (backward compat with pre-protocol messages). */
  type?: InboxMessageType;
  /** Workflow kind; undefined counts as task (legacy). */
  kind?: InboxKind;
  /** ask/reply share a thread id so a response is matched to its request. */
  thread?: string;
  /** on an ask: the session id to send the reply back to. */
  replyTo?: string;
  text: string;
  sentAt: number;
  readAt: number | null;
}

const INSTANCES_DIR = () => dataPath("instances");
/** Read messages are kept this long for diagnostics, then pruned. Unread are never pruned. */
export const DEFAULT_READ_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Target must be a plain session id (letters/digits/hyphen) — blocks path traversal. */
const TARGET_RE = /^[0-9A-Za-z-]{4,64}$/;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Inbox {
  private inboxDir: string;
  private rootDir: string;
  private sender: InboxSender;
  /** Monotonic per-sender timestamp: multiple sends in the same ms keep order. */
  private lastSentAt = 0;

  /** rootDir overrides ~/.ouroboros/instances — used by tests to isolate to a temp dir. */
  constructor(me: { sessionId: string; name: string; device: string }, rootDir?: string) {
    this.rootDir = rootDir ?? INSTANCES_DIR();
    this.inboxDir = join(this.rootDir, me.sessionId, "inbox");
    this.sender = { sessionId: me.sessionId, name: me.name, device: me.device };
    try { mkdirSync(this.inboxDir, { recursive: true }); } catch  (__ouroborosErr) { reportError("coordination.inbox", __ouroborosErr);  /* best-effort */ }
  }

  /** Runtime display-name rename — new outgoing messages carry the new sender name. */
  setName(name: string): void {
    if (name) this.sender.name = name;
  }

  /** Core write used by all variants. Never throws. */
  private write(
    target: string,
    text: string,
    opts: { type?: InboxMessageType; kind?: InboxKind; thread?: string; replyTo?: string } = {},
  ): { ok: boolean; error?: string; id?: string } {
    const t = (target || "").trim();
    if (!TARGET_RE.test(t)) return { ok: false, error: `Invalid target session id: "${target}"` };
    const sentAt = Math.max(Date.now(), this.lastSentAt + 1);
    this.lastSentAt = sentAt;
    const msg: InboxMessage = {
      id: randomUUID(),
      from: { ...this.sender },
      to: t,
      text: String(text).slice(0, 4000),
      sentAt,
      readAt: null,
    };
    if (opts.type) msg.type = opts.type;
    if (opts.kind) msg.kind = opts.kind;
    if (opts.thread) msg.thread = opts.thread;
    if (opts.replyTo) msg.replyTo = opts.replyTo;
    const targetDir = join(this.rootDir, t, "inbox");
    try {
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, `${msg.id}.json`), JSON.stringify(msg, null, 2), "utf-8");
      return { ok: true, id: msg.id };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /** Send a notification message to another instance. Never throws. */
  send(target: string, text: string, kind: InboxKind = "task"): { ok: boolean; error?: string; id?: string } {
    return this.write(target, text, { kind });
  }

  /** Ask another instance a question; returns the thread id to await a reply on. */
  sendAsk(target: string, text: string, kind: InboxKind = "question"): { ok: boolean; error?: string; thread?: string } {
    const thread = randomUUID();
    const r = this.write(target, text, { type: "ask", kind, thread, replyTo: this.sender.sessionId });
    return r.ok ? { ok: true, thread } : { ok: false, error: r.error };
  }

  /** Reply to an ask, reusing the ask's thread id so the asker can match it. */
  sendReply(to: string, thread: string, text: string, kind: InboxKind = "result"): { ok: boolean; error?: string } {
    return this.write(to, text, { type: "reply", kind, thread });
  }

  /** Read unread messages, oldest-first. If markRead, stamp readAt and rewrite. */
  readOwnInbox(markRead: boolean): InboxMessage[] {
    const out: InboxMessage[] = [];
    let files: string[] = [];
    try { files = readdirSync(this.inboxDir).filter((f) => f.endsWith(".json")); } catch { return out; }
    for (const f of files) {
      try {
        const msg = JSON.parse(readFileSync(join(this.inboxDir, f), "utf-8")) as InboxMessage;
        if (!msg || msg.readAt) continue;
        // The filename is authoritative — an externally rewritten file must not
        // make messagePath(id) point at a nonexistent path.
        msg.id = f.replace(/\.json$/, "");
        if (markRead) {
          msg.readAt = Date.now();
          writeFileSync(join(this.inboxDir, f), JSON.stringify(msg, null, 2), "utf-8");
        }
        out.push(msg);
      } catch  (__ouroborosErr) { reportError("coordination.inbox", __ouroborosErr);  /* corrupt message — skip */ }
    }
    // Chronological; ties (same-ms sends) break on id so the order is stable
    // regardless of readdir order.
    out.sort((a, b) => a.sentAt - b.sentAt || a.id.localeCompare(b.id));
    return out;
  }

  /** Oldest unread ask addressed to me (does NOT stamp read — call markMessageRead to claim). */
  nextUnreadAsk(): InboxMessage | null {
    return this.readOwnInbox(false).find((m) => m.type === "ask") ?? null;
  }

  /** Absolute path of a message file (id is the filename stem). */
  messagePath(id: string): string {
    return join(this.inboxDir, `${id}.json`);
  }

  /** Stamp readAt on one specific message (used to claim an ask at-most-once). */
  markMessageRead(id: string): void {
    try {
      const p = this.messagePath(id);
      const msg = JSON.parse(readFileSync(p, "utf-8")) as InboxMessage;
      msg.readAt = Date.now();
      writeFileSync(p, JSON.stringify(msg, null, 2), "utf-8");
    } catch  (__ouroborosErr) { reportError("coordination.inbox", __ouroborosErr);  /* best-effort */ }
  }

  /**
   * Block until a reply for `thread` arrives in my inbox (or timeout/abort).
   * Consumes the reply (stamps read) so it is not surfaced again. Never throws.
   */
  async awaitReply(
    thread: string,
    timeoutMs: number,
    isAborted?: () => boolean,
    pollMs = 1000,
  ): Promise<{ text: string } | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isAborted?.()) return null;
      const reply = this.readOwnInbox(false).find((m) => m.type === "reply" && m.thread === thread);
      if (reply) {
        this.markMessageRead(reply.id);
        return { text: reply.text };
      }
      await sleep(pollMs);
    }
    return null;
  }

  markAllRead(): number {
    const msgs = this.readOwnInbox(false);
    for (const m of msgs) {
      try {
        m.readAt = Date.now();
        writeFileSync(join(this.inboxDir, `${m.id}.json`), JSON.stringify(m, null, 2), "utf-8");
      } catch  (__ouroborosErr) { reportError("coordination.inbox", __ouroborosErr);  /* best-effort */ }
    }
    return msgs.length;
  }

  countUnread(): number {
    return this.readOwnInbox(false).length;
  }

  /**
   * Delete read messages older than `maxAgeMs` (default 7 days). Unread messages
   * are never touched; read files otherwise accumulate forever and are re-read
   * by every inbox poll. Best-effort: a corrupt/unreadable file is kept.
   */
  pruneRead(
    maxAgeMs: number = DEFAULT_READ_RETENTION_MS,
    now: number = Date.now(),
  ): { deleted: number; kept: number } {
    let deleted = 0;
    let kept = 0;
    let files: string[] = [];
    try { files = readdirSync(this.inboxDir).filter((f) => f.endsWith(".json")); } catch { return { deleted, kept }; }
    const age = Math.max(0, Number(maxAgeMs) || 0);
    for (const f of files) {
      try {
        const msg = JSON.parse(readFileSync(join(this.inboxDir, f), "utf-8")) as InboxMessage;
        const readAt = Number(msg?.readAt);
        if (msg?.readAt && Number.isFinite(readAt) && now - readAt > age) {
          unlinkSync(join(this.inboxDir, f));
          deleted++;
        } else {
          kept++;
        }
      } catch { kept++; /* corrupt file — never delete blindly */ }
    }
    return { deleted, kept };
  }
}
