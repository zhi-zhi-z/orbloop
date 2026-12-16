// =============================================================================
// Group-protocol P0 test harness.
//
// Real group/inbox fixtures for the adversarial matrix. Every fixture uses a
// unique group + session ids inside the test file's temp OUROBOROS_DATA_HOME so
// tests never touch real groups, inboxes, or another file's process state.
// =============================================================================

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Inbox } from "../../src/coordination/inbox.js";
import { createGroup, addMember, setGroupAutonomy } from "../../src/coordination/groups.js";

export interface FixtureMember {
  sessionId: string;
  role: "lead" | "member";
  name: string;
}

export interface GroupFixture {
  groupId: string;
  rootDir: string;
  members: FixtureMember[];
  inboxes: Map<string, Inbox>;
  inbox(sessionId: string): Inbox;
}

let seq = 0;
/** Unique, Inbox-safe session id: letters/digits/hyphen, 4..64 chars. */
export function sid(tag: string): string {
  seq++;
  const suffix = `${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 6)}`;
  return `p0-${tag}-${suffix}`.slice(0, 64);
}

export function makeInbox(home: string, sessionId: string, name = sessionId): Inbox {
  return new Inbox({ sessionId, name, device: "test" }, join(home, "instances"));
}

/** Create a real persisted group with real inbox directories for each member. */
export function makeGroupFixture(
  home: string,
  members: FixtureMember[],
  opts: { mode?: "off" | "on-message" | "patrol" | "always"; onMessageCooldownSec?: number } = {},
): GroupFixture {
  const rootDir = join(home, "instances");
  const g = createGroup({
    name: `P0 ${seq++}-${Math.random().toString(36).slice(2, 8)}`,
    description: "P0 adversarial group fixture",
  });
  for (const m of members) addMember(g.id, { sessionId: m.sessionId, role: m.role, name: m.name });
  setGroupAutonomy(g.id, {
    mode: opts.mode ?? "on-message",
    onMessageCooldownSec: opts.onMessageCooldownSec ?? 0,
    maxTurnsPerHour: 1000,
    maxTokensPerHour: 10_000_000,
  });
  const inboxes = new Map<string, Inbox>();
  for (const m of members) inboxes.set(m.sessionId, makeInbox(home, m.sessionId, m.name));
  return {
    groupId: g.id,
    rootDir,
    members,
    inboxes,
    inbox(sessionId: string): Inbox {
      const existing = inboxes.get(sessionId);
      if (existing) return existing;
      const ib = makeInbox(home, sessionId);
      inboxes.set(sessionId, ib);
      return ib;
    },
  };
}

/** Raw legacy note: type=note, NO kind field (must be treated as task). */
export function writeLegacyNote(
  home: string,
  targetSessionId: string,
  from: { sessionId: string; name: string; device?: string },
  text: string,
): string {
  const dir = join(home, "instances", targetSessionId, "inbox");
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const msg = {
    id,
    from: { sessionId: from.sessionId, name: from.name, device: from.device ?? "test" },
    to: targetSessionId,
    text,
    sentAt: Date.now(),
    readAt: null,
  };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(msg, null, 2), "utf-8");
  return id;
}

export function makeProvider(text = "ACK", captured?: any[]) {
  return {
    call: (params: any) => {
      captured?.push(params);
      return (async function* () {
        yield { type: "text_delta", delta: text };
        yield { type: "usage", promptTokens: 100, completionTokens: 20, totalTokens: 120, cacheHitTokens: 80, cacheMissTokens: 20 };
      })();
    },
  };
}

export function fakeDeps(provider: any) {
  return {
    provider,
    toolRegistry: { listAll: () => [], resolve: () => undefined },
    toolExecutor: { execute: async () => ({ success: true, output: "" }) },
    memoryStorage: { query: () => [], write: () => {}, flushToDisk: () => {}, counts: () => ({ working: 0, longterm: 0 }) },
  };
}

export interface HarnessState {
  sessionId: string;
  inbox: any;
  groupContext?: any;
  peers?: any[];
  providerText?: string;
  captured?: any[];
  blackboard?: any;
}

/**
 * Reset every piece of module-level loop/ask/autonomy state the P0 matrix can
 * observe. Call before each test and after any test that sets a runner.
 */
export function resetHarness(seam: any, s: HarnessState): void {
  seam.resetAskState?.();
  seam.resetAutonomyState?.();
  seam.setAutonomyRunner(null);
  seam.resetHistory?.();
  seam.setSessionId(s.sessionId);
  seam.setCtxWin(10_000_000);
  seam.setCompressionEnabled(false);
  seam.setTodos([]);
  seam.setGroupContext(s.groupContext ?? null);
  seam.setPendingWakePeers(s.peers ?? []);
  seam.setPendingGroupFinalize(false);
  seam.setInbox(s.inbox);
  seam.setBlackboard(s.blackboard ?? null);
  seam.setDeps(fakeDeps(makeProvider(s.providerText ?? "ACK", s.captured)));
  seam.telemetry?.().reset?.();
}

/** Fake inbox for ask-budget tests: no files, immediate reply, failure injection. */
export function makeAskInbox(opts: { failFirst?: boolean } = {}) {
  const sent: Array<{ target: string; question: string }> = [];
  let attempts = 0;
  return {
    sent,
    inbox: {
      readOwnInbox: () => [],
      sendAsk: (target: string, question: string) => {
        attempts++;
        if (opts.failFirst && attempts === 1) return { ok: false, error: "transient write failure" };
        sent.push({ target, question });
        return { ok: true, thread: `t-${sent.length}` };
      },
      awaitReply: async () => ({ text: "answer" }),
    },
  };
}
