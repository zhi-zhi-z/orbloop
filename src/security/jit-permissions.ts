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
    this.loadTokens();
  }

  /** Env override wins; otherwise reuse the persisted 0o600 secret so tokens
   *  survive a process restart; first boot creates it without clobbering races. */
  private loadOrCreateSecret(): string {
    const env = process.env["OUROBOROS_JIT_SECRET"];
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
    ttlMs?: number,
  ): JitToken {
    const ttl = ttlMs ?? (scope === "one-shot" ? 60_000 : scope === "session" ? 3_600_000 : 86_400_000);
    const token: Omit<JitToken, "signature"> = {
      tokenId: `jit-${randomUUID().slice(0, 8)}`,
      agentId,
      tool,
      reason,
      scope,
      issuedAt: Date.now(),
      expiresAt: Date.now() + ttl,
    };

    const signature = this.sign(token);
    const fullToken: JitToken = { ...token, signature };
    this.tokens.set(fullToken.tokenId, fullToken);
    this.persistToken(fullToken);

    return fullToken;
  }

  /** Validate a JIT token */
  validate(tokenId: string, tool: string): { valid: boolean; reason?: string } {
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

    // Check tool match (exact or wildcard)
    if (token.tool !== "*" && token.tool !== tool) {
      return { valid: false, reason: `Token scoped to ${token.tool}, not ${tool}` };
    }

    // One-shot: auto-expire after first use (persist consumption for restart safety).
    if (token.scope === "one-shot") {
      this.tokens.delete(tokenId);
      this.persistAudit({ consumedId: tokenId });
    }

    return { valid: true };
  }

  /** Revoke a token (persisted as an audit record so restart can't revive it). */
  revoke(tokenId: string): boolean {
    const had = this.tokens.delete(tokenId);
    if (had) this.persistAudit({ revokedId: tokenId });
    return had;
  }

  /** List active tokens */
  listActive(): JitToken[] {
    const now = Date.now();
    return [...this.tokens.values()].filter((t) => t.expiresAt > now);
  }

  private sign(payload: Omit<JitToken, "signature">): string {
    const data = `${payload.tokenId}:${payload.agentId}:${payload.tool}:${payload.issuedAt}:${payload.expiresAt}`;
    return createHmac("sha256", this.secret).update(data).digest("hex").slice(0, 32);
  }

  private persistToken(token: JitToken): void {
    try {
      appendPrivateFile(this.tokensPath, JSON.stringify(token) + "\n");
    } catch (e) { reportError("security.jit-permissions", e); /* non-critical */ }
  }

  private persistAudit(record: TokenAuditRecord): void {
    try {
      appendPrivateFile(this.tokensPath, JSON.stringify(record) + "\n");
    } catch (e) { reportError("security.jit-permissions", e); /* non-critical */ }
  }

  private loadTokens(): void {
    if (!existsSync(this.tokensPath)) return;
    try {
      const raw = readFileSync(this.tokensPath, "utf-8");
      const lines = raw.split("\n").filter((l) => l.trim());
      const revoked = new Set<string>();
      const consumed = new Set<string>();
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
        this.tokens.set(token.tokenId, token);
      }
    } catch (e) { reportError("security.jit-permissions", e); }
  }
}
