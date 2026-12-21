import { reportError } from "../util/error-report.js";

// Headless WeChat loop: read-only tool allowlist, explicit per-call timeout +
// AbortSignal, wall-clock/turn/token budgets, and a hard per-call allowlist
// check before toolExecutor.execute. This does NOT grant writes/bash to WeChat.
import { filterWechatTools, wechatToolAllowed } from "./headless-policy.js";

export interface WechatLoopDeps {
  provider: any;
  toolRegistry: any;
  toolExecutor: any;
  memoryExtractor?: any;
  sessionId: string;
  systemPrompt?: string;
  temperature?: number;
  maxOutputTokens?: number;
  thinking?: any;
  maxTurns?: number;
  turnTimeoutMs?: number;
  callTimeoutMs?: number;
  maxTurnTokens?: number;
}

const DEFAULT_SYSTEM_PROMPT = "你是 Ouroboros AI 助手，通过企业微信与用户交流。使用中文回复，简洁明了。当前为只读模式：只能查询，不能修改文件、执行 bash 或调用其他写操作。";
const DEFAULT_MAX_TURNS = 5;
const DEFAULT_TURN_TIMEOUT_MS = 300_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TURN_TOKENS = 120_000;

function envInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function createWechatLoop(deps: WechatLoopDeps): (input: string) => Promise<string> {
  const history: any[] = [];
  const maxTurns = deps.maxTurns ?? envInt("WECHAT_MAX_TURNS", DEFAULT_MAX_TURNS);
  const turnTimeoutMs = deps.turnTimeoutMs ?? envInt("WECHAT_TURN_TIMEOUT_MS", DEFAULT_TURN_TIMEOUT_MS);
  const callTimeoutMs = deps.callTimeoutMs ?? envInt("WECHAT_LLM_TIMEOUT_MS", DEFAULT_CALL_TIMEOUT_MS);
  const maxTurnTokens = deps.maxTurnTokens ?? envInt("WECHAT_MAX_TURN_TOKENS", DEFAULT_MAX_TURN_TOKENS);
  const sp = deps.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;

  return async function queryLoop(input: string): Promise<string> {
    history.push({ role: "user", content: input });
    try {
      deps.memoryExtractor?.extract?.({ taskDescription: input, userInput: input, workerResult: "", agentId: "wechat", sessionId: deps.sessionId });
    } catch  (__ouroborosErr) { reportError("wechat.headless-loop", __ouroborosErr);  /* memory extraction is best-effort */ }

    const messages = history.slice(-30);
    const tools = filterWechatTools(deps.toolRegistry.listAll())
      .filter((t: any) => t.source === "builtin")
      .map((t: any) => {
        const props: Record<string, any> = {};
        for (const pr of t.parameters ?? []) props[pr.name] = { type: pr.type, description: pr.description };
        return {
          name: t.fqn.replace(/:/g, "_"), description: t.description,
          parameters: { type: "object", properties: props, required: (t.parameters ?? []).filter((p: any) => p.required).map((p: any) => p.name) },
        };
      });

    let full = "";
    let tokensUsed = 0;
    const startedAt = Date.now();
    for (let turn = 0; turn < maxTurns; turn++) {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= turnTimeoutMs) { full += "\n[Error] turn timeout"; break; }
      const remaining = Math.max(1, turnTimeoutMs - elapsed);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), Math.min(callTimeoutMs, remaining));
      let txt = "";
      const tcs: any[] = [];
      try {
        const stream = deps.provider.call({
          messages, systemPrompt: sp,
          temperature: deps.temperature ?? 0.3,
          maxTokens: deps.maxOutputTokens ?? 4096,
          thinking: deps.thinking ?? "auto",
          tools, toolChoice: "auto",
          signal: ac.signal,
        });
        for await (const c of stream) {
          if (c.type === "text_delta") txt += (c as any).delta ?? "";
          if (c.type === "usage") tokensUsed += Number((c as any).totalTokens ?? 0);
          if (c.type === "tool_use_stop" && (c as any).parsedArgs) {
            tcs.push({ id: (c as any).id, name: ((c as any).name ?? "").replace(/_/g, ":"), args: (c as any).parsedArgs });
          }
        }
      } catch (e: any) {
        full += ac.signal.aborted ? "\n[Error] request timed out" : `\n[Error] ${String(e?.message ?? e).slice(0, 160)}`;
        break;
      } finally {
        clearTimeout(timer);
      }
      full += txt;
      const tcMsg = tcs.map((tc: any) => ({ id: tc.id, type: "function" as const, function: { name: tc.name.replace(/:/g, "_"), arguments: JSON.stringify(tc.args) } }));
      messages.push(tcMsg.length > 0 ? { role: "assistant", content: txt || "", toolCalls: tcMsg } : { role: "assistant", content: txt || " " });
      if (tcs.length === 0) {
        history.push({ role: "assistant", content: txt || " " });
        break;
      }
      for (const tc of tcs) {
        // Hard allowlist gate: disallowed tool calls (bash/write/rm/...) never
        // reach toolExecutor even if the model hallucinates them.
        if (!wechatToolAllowed(tc.name)) {
          messages.push({ role: "tool", content: `Error: tool "${tc.name}" is not allowed in WeChat read-only mode. Use read-only tools only.`, toolCallId: tc.id });
          continue;
        }
        try {
          const r = await deps.toolExecutor.execute(tc.name, tc.args, {
            agentId: "wechat", instanceId: "", emit: () => {},
            getBudget: () => ({ turnsUsed: turn, tokensUsed }),
          });
          messages.push({ role: "tool", content: r.success ? r.output : `Error: ${r.error}`, toolCallId: tc.id });
        } catch (e: any) {
          messages.push({ role: "tool", content: `Error: ${String(e?.message ?? e).slice(0, 160)}`, toolCallId: tc.id });
        }
      }
      if (tokensUsed >= maxTurnTokens) { full += "\n[Error] token budget exceeded"; break; }
    }
    return full || "处理失败，请重试。";
  };
}
