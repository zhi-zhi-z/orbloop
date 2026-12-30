import { reportError } from "../util/error-report.js";

// =============================================================================
// JIT Permissions — Time-limited signed permission tokens (Phase 6)
// Tokens are signed with a per-data-home secret persisted at permissions/jit-secret
// (0o600) so session/persistent tokens survive restart. One-shot tokens are
// never reloaded; revocations/consumptions are appended as audit records.
// =============================================================================

import { randomUUID, createHmac } from "node:crypto";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataPath } from "../data-home.js";
import { writePrivateFile, appendPrivateFile } from "../util/private-files.js";
import { withFileLock } from "../coordination/file-lock.js";
import { SESSION_ALL_EXCLUDED_TOOL_KEYS, wildcardGrantCovers, type GrantScope } from "./grant-scope.js";

export type PermissionScope = "one-shot" | "session" | "persistent";

export interface JitToken {
  tokenId: string;
  agentId: string;
  tool: string;
  reason: string;
  scope: PermissionScope;
  issuedAt: number;
  expiresAt: number;
  signature: string;
  // Audit provenance (issue #59). Optional so tokens persisted by older builds
  // still load — a legacy `tool:"*"` token has no exclusions and is therefore
  // treated as a session grant (write/edit/rm/bash stay out).
  /** Tool that raised the prompt that produced this grant. */
  triggerTool?: string;
  /** "all" (session-wide) or "tool" (exactly `grantedTools`). */
  grantedScope?: "all" | "tool";
  /** Exact tool names an exact grant covers. */
  grantedTools?: string[];
  /** Tools a `tool:"*"` grant does not cover; `[]` = every tool really. */
  excludedTools?: string[];
}

export interface JitRequestOptions {
  /** Override the scope's default TTL. */
  ttlMs?: number;
  /** Provenance + granted scope written into the token (and the audit line). */
  grant?: GrantScope;
}

interface TokenAuditRecord { revokedId?: string; consumedId?: string }

export class JitPermissionManager {
  private tokens = new Map<string, JitToken>();
  private secret: string;
  private tokensPath: string;
  private secretPath: string;

  constructor() {
    const permDir = dataPath("permissions");
    if (!existsSync(permDir)) mkdirSync(permDir, { recursive: true, mode: 0o700 });
    this.tokensPath = join(permDir, "tokens.jsonl");
    this.secretPath = join(permDir, "jit-secret");
    this.secret = this.loadOrCreateSecret();
    this.refreshTokens();
  }

  /** Env override wins; otherwise reuse the persisted 0o600 secret so tokens
   *  survive a process restart; first boot creates it without clobbering races. */
  private loadOrCreateSecret(): string {
    const env = process.env["ORBLOOP_JIT_SECRET"];
    if (env && env.trim()) return env.trim();
    let existing: string | undefined;
    if (existsSync(this.secretPath)) {
      try {
        const s = readFileSync(this.secretPath, "utf-8").trim();
        if (s.length >= 16) existing = s;
      } catch (e) { reportError("security.jit-permissions", e); }
    }
    if (existing) return existing;
    const fresh = `jit-${randomUUID()}`;
    try {
      writePrivateFile(this.secretPath, fresh, { flag: existsSync(this.secretPath) ? "w" : "wx" });
      return fresh;
    } catch (e: any) {
      if (e?.code === "EEXIST") {
        try {
          const other = readFileSync(this.secretPath, "utf-8").trim();
          if (other.length >= 16) return other;
        } catch (e2) { reportError("security.jit-permissions", e2); }
      }
      reportError("security.jit-permissions", e);
      return fresh; // in-memory fallback; restart won't validate persisted tokens
    }
  }

  /** Request a JIT permission token */
  request(
    agentId: string,
    tool: string,
    reason: string,
    scope: PermissionScope = "one-shot",
    options: JitRequestOptions = {},
  ): JitToken {
    const ttl = options.ttlMs ?? (scope === "one-shot" ? 60_000 : scope === "session" ? 3_600_000 : 86_400_000);
    const grant = options.grant;
    const token: Omit<JitToken, "signature"> = {
      tokenId: `jit-${randomUUID().slice(0, 8)}`,
      agentId,
      tool,
      reason,
      scope,
      issuedAt: Date.now(),
      expiresAt: Date.now() + ttl,
      ...(grant
        ? {
            triggerTool: grant.triggerTool,
            grantedScope: grant.grantedScope,
            ...(grant.grantedTools ? { grantedTools: [...grant.grantedTools] } : {}),
            ...(grant.excludedTools ? { excludedTools: [...grant.excludedTools] } : {}),
          }
        : {}),
    };

    const signature = this.sign(token);
    const fullToken: JitToken = { ...token, signature };
    this.tokens.set(fullToken.tokenId, fullToken);
    this.persistToken(fullToken);

    return fullToken;
  }

  /** Validate a JIT token */
  validate(tokenId: string, tool: string): { valid: boolean; reason?: string } {
    // Multi-process: another manager may have issued or revoked tokens since our
    // last call. Reload the shared store first (one-shot tokens remain process-
    // local and are kept separately by refreshTokens).
    this.refreshTokens();
    const token = this.tokens.get(tokenId);
    if (!token) return { valid: false, reason: "Token not found" };

    // Verify signature
    const { signature, ...payload } = token;
    const expectedSig = this.sign(payload);
    if (signature !== expectedSig) {
      return { valid: false, reason: "Token signature invalid (tampered)" };
    }

    // Check expiry
    if (Date.now() > token.expiresAt) {
      this.tokens.delete(tokenId);
      return { valid: false, reason: `Token expired at ${new Date(token.expiresAt).toISOString()}` };
    }

    // Check tool match (exact, or wildcard within the grant's stated scope).
    if (token.tool !== "*" && token.tool !== tool) {
      return { valid: false, reason: `Token scoped to ${token.tool}, not ${tool}` };
    }
    // Issue #59: a session-wide grant never silently covers write/edit/rm/bash.
    // Tokens issued by the `bypass` mode state `excludedTools: []` explicitly;
    // legacy wildcard tokens (no field) fall back to the default carve-outs.
    const excluded = Array.isArray(token.excludedTools) ? token.excludedTools : undefined;
    if (token.tool === "*" && !wildcardGrantCovers(tool, excluded)) {
      return { valid: false, reason: `Session-wide grant does not cover ${tool} (${SESSION_ALL_EXCLUDED_TOOL_KEYS.join("/")} need their own approval)` };
    }

    // One-shot: auto-expire after first use (persist consumption for restart safety).
    if (token.scope === "one-shot") {
      this.tokens.delete(tokenId);
      this.persistAudit({ consumedId: tokenId });
    }

    return { valid: true };
  }

  /** Revoke a token (persisted as an audit record so restart can't revive it).
   *  Serialized via a file lock + refresh so a revoke in one engine is seen by
   *  other live engines and can't interleave with concurrent audit appends. */
  revoke(tokenId: string): boolean {
    try {
      return withFileLock(this.tokensPath, () => {
        this.refreshTokens();
        if (!this.tokens.has(tokenId)) return false;
        if (!this.persistAudit({ revokedId: tokenId })) return false;
        this.tokens.delete(tokenId);
        return true;
      }, { retries: 10, retryDelayMs: 20 });
    } catch (e) {
      reportError("security.jit-permissions", e); // busy lock → fail closed (not revoked)
      return false;
    }
  }

  /** List active tokens (re-reads the shared store so other engines' tokens show). */
  listActive(): JitToken[] {
    this.refreshTokens();
    const now = Date.now();
    return [...this.tokens.values()].filter((t) => t.expiresAt > now);
  }

  private sign(payload: Omit<JitToken, "signature">): string {
    const base = `${payload.tokenId}:${payload.agentId}:${payload.tool}:${payload.issuedAt}:${payload.expiresAt}`;
    // The grant-scope fields decide what a wildcard token covers, so they are
    // signed too. Tokens persisted before issue #59 have none of them and keep
    // their original HMAC (an upgrade must not invalidate live grants); those
    // legacy tokens are treated as session grants by validate().
    const scoped = payload.triggerTool || payload.grantedScope || payload.grantedTools || payload.excludedTools;
    const data = scoped
      ? `${base}:${payload.triggerTool ?? ""}:${payload.grantedScope ?? ""}:${(payload.grantedTools ?? []).join("|")}:${(payload.excludedTools ?? []).join("|")}`
      : base;
    return createHmac("sha256", this.secret).update(data).digest("hex").slice(0, 32);
  }

  private persistToken(token: JitToken): void {
    try {
      appendPrivateFile(this.tokensPath, JSON.stringify(token) + "\n");
    } catch (e) { reportError("security.jit-permissions", e); /* non-critical */ }
  }

  private persistAudit(record: TokenAuditRecord): boolean {
    try {
      appendPrivateFile(this.tokensPath, JSON.stringify(record) + "\n");
      return true;
    } catch (e) { reportError("security.jit-permissions", e); return false; }
  }

  /** Reload the shared token store; keep in-process one-shot tokens (never
   *  loaded from disk, so a restart can't replay one). Revoked/consumed audit
   *  records from any process are applied. */
  private refreshTokens(): void {
    const keptOneShots = new Map([...this.tokens].filter(([, t]) => t.scope === "one-shot"));
    let store: { tokens: Map<string, JitToken>; revoked: Set<string>; consumed: Set<string> } | null;
    try {
      store = this.readTokenStore();
    } catch (e) {
      reportError("security.jit-permissions", e);
      return; // unreadable store: keep last known in-memory state
    }
    for (const id of keptOneShots.keys()) {
      if (store.revoked.has(id) || store.consumed.has(id)) keptOneShots.delete(id);
    }
    this.tokens = new Map([...store.tokens, ...keptOneShots]);
  }

  private readTokenStore(): { tokens: Map<string, JitToken>; revoked: Set<string>; consumed: Set<string> } {
    const tokens = new Map<string, JitToken>();
    const revoked = new Set<string>();
    const consumed = new Set<string>();
    if (!existsSync(this.tokensPath)) return { tokens, revoked, consumed };
    const raw = readFileSync(this.tokensPath, "utf-8");
    const lines = raw.split("\n").filter((l) => l.trim());
    const loaded: JitToken[] = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as any;
        if (obj?.revokedId) { revoked.add(String(obj.revokedId)); continue; }
        if (obj?.consumedId) { consumed.add(String(obj.consumedId)); continue; }
        loaded.push(obj as JitToken);
      } catch (e) { reportError("security.jit-permissions", e); /* skip invalid line */ }
    }
    for (const token of loaded) {
      if (!token || typeof token.tokenId !== "string" || typeof token.expiresAt !== "number") continue;
      if (token.expiresAt <= Date.now()) continue;
      if (token.scope === "one-shot") continue; // never replay a one-shot across restart
      if (revoked.has(token.tokenId) || consumed.has(token.tokenId)) continue;
      tokens.set(token.tokenId, token);
    }
    return { tokens, revoked, consumed };
  }
}
