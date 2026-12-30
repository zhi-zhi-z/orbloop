// =============================================================================
// Tool-result context budget — the 2026-12-30 "small task burned the turn
// budget" regression suite.
//
// Evidence: feedback pack orbloop反馈-20261230-191217 (v1.25.15, session
// 20261230-175536-0daf). ONE conversation, 11 turns / 51 LLM calls / 76 tool
// results, stopped FIVE times by `Turn stopped: token budget exceeded`:
//
//   turn 2  10 steps, prompt 15,400 → 46,381   = 318,260 / 300,000  (step 10)
//   turn 5   5 steps, prompt 65,418 → 81,634   = 367,370 / 300,000  (step 5)
//   turn 7   4 steps, prompt 92,142 → 104,640  = 393,238 / 300,000  (step 4)
//
// The turn budget sums the prompt of EVERY step, so a tool result is paid again
// on every later step. The legacy 8,000-char cap kept 6,000 chars per result
// (head 4,000 + tail 2,000) — up to 3,151 provider tokens each, 50 of the 76
// results above 1,000 tokens. These tests pin the fix: a per-result TOKEN budget
// (a char count cannot bound tokens: 0.31-0.53 tokens/char on the same bodies),
// an explicit truncation marker that says how much was cut and how to reach the
// rest, and webfetch/readable-text extraction so a page arrives as body text
// instead of one 30KB line.
//
// The `RECORDED` replay below is the threshold's derivation, not decoration:
// it reproduces the recorded turn totals to <1% and shows the largest per-result
// budget that keeps every recorded turn inside 300,000.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ESTIMATOR_SAFETY_RATIO,
  TOOL_OUTPUT_MAX_CHARS,
  TOOL_OUTPUT_MAX_TOKENS,
  estimateOutputTokens,
  sanitizeToolOutput,
  toolOutputBudgetChars,
  truncationHint,
} from "../src/tools/output.js";
import { decodeHtmlEntities, htmlToReadableText } from "../src/tools/readable-text.js";

/** One netease-search song record (~600-700 chars): the exact shape of the
 *  12.8k-50k-char curl responses that dominated the incident, CJK names + long
 *  image URLs + numeric ids included. */
function songRecord(i: number): string {
  return JSON.stringify({
    album: {
      publishTime: 1706112000000 + i,
      size: 2,
      artist: {
        img1v1Url: `https://p2.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805-${i}.jpg`,
        musicSize: 0, albumSize: 0, img1v1: 0, name: "", alias: [], id: 0, picId: 0,
      },
      copyrightId: -1,
      name: `墨梅 第${i}版`,
      id: 183975896 + i,
      picId: 109951169281039764 + i,
      mark: 0,
      status: 1,
    },
    fee: 8,
    duration: 182978 + i,
    rtype: 0,
    ftype: 0,
    artists: [{ id: 9489 + i, name: "谭维维", picUrl: null, alias: [], albumSize: 0, musicSize: 0, picId: 0 }],
    name: `墨梅（经典咏流传 第${i}期）`,
    id: 35984914 + i,
  });
}

/** A realistic `orbloop:curl` body of at least `chars` characters. */
function searchPayload(chars: number): string {
  const songs: string[] = [];
  let size = 0;
  for (let i = 0; size < chars; i++) {
    const rec = songRecord(i);
    songs.push(rec);
    size += rec.length + 1;
  }
  return `HTTP 200\n{"result":{"songCount":${songs.length},"songs":[${songs.join(",")}]}}`;
}

const CURL_ARGS = { url: "https://music.163.com/api/search/get/web?s=%E5%A2%A8%E6%A2%85&type=1&limit=30" };

/** Provider-billed tokens per char for these bodies, measured from the recorded
 *  turn deltas: 6,000 kept chars cost 2,500 tokens on average and 3,151 at the
 *  worst. The local estimator charges 0.311 — the 1.35-1.69× gap that
 *  ESTIMATOR_SAFETY_RATIO covers. */
const PROVIDER_TOKENS_PER_CHAR = { avg: 0.42, worst: 0.525 };
const TURN_BUDGET = 300_000;

test("超长工具结果：按 token 预算截断，标记写明保留/总量和查看方式", () => {
  const payload = searchPayload(20_865);
  const out = sanitizeToolOutput(payload, "orbloop:curl", { args: CURL_ARGS });

  assert.ok(out.length < payload.length, "must be bounded");
  const m = /output truncated: kept (\d+) of (\d+) chars \(head (\d+) \+ tail (\d+), dropped (\d+)\); (.+)\]/.exec(out);
  assert.ok(m, `truncation marker missing/incomplete: ${out.slice(0, 200)}`);
  const [, kept, total, head, tail, dropped, hint] = m!;
  assert.equal(Number(total), payload.length, "marker must report the full original length");
  assert.equal(Number(head) + Number(tail), Number(kept), "head + tail must equal what was kept");
  assert.equal(Number(dropped), Number(total) - Number(kept), "dropped count must add up");
  assert.ok(Number(kept) < Number(total), "this fixture must actually be cut");
  assert.match(hint, /limit\/offset|narrow/i, `curl hint must say how to get the rest: ${hint}`);

  // Head and tail survive verbatim around the marker (no silent middle loss).
  assert.ok(out.startsWith(payload.slice(0, Number(head))), "head must be the real prefix");
  assert.ok(out.endsWith(payload.slice(payload.length - Number(tail))), "tail must be the real suffix");
  // The kept body stays inside the local token budget; only the marker rides on top.
  const body = out.slice(0, Number(head)) + out.slice(out.length - Number(tail));
  const localBudget = TOOL_OUTPUT_MAX_TOKENS / ESTIMATOR_SAFETY_RATIO;
  assert.ok(estimateOutputTokens(body) <= localBudget + 5, `body must fit the token budget: ${estimateOutputTokens(body)}`);
});

test("read：标记给出可直接续读的 offset，而不是笼统的“已截断”", () => {
  const file = Array.from({ length: 1200 }, (_, i) => `${i + 1}: const value${i} = ${i};`).join("\n");
  const out = sanitizeToolOutput(file, "orbloop:read", { args: { path: "C:\\work\\big.ts" } });
  assert.match(out, /continue with read path="C:\\work\\big\.ts" offset=\d+/);
  const offset = Number(/offset=(\d+)/.exec(out)![1]);
  const keptHead = Number(/head (\d+) \+/.exec(out)![1]);
  const expected = file.slice(0, keptHead).split("\n").length; // next unread line number
  assert.equal(offset, expected, "offset must point at the first line not in the kept head");
  assert.ok(offset > 10 && offset < 1200, `offset must be usable (${offset})`);
  assert.match(truncationHint("orbloop:bash", {}, 0), /head\/tail\/grep/);
  assert.match(truncationHint(undefined, undefined, 0), /narrow the request/);
});

test("read：按提示接第二次 read 时 offset 必须继续增大（不能原地打转）", () => {
  // read prints "N: text" from the offset it was called with, so the next
  // unread line is args.offset + (newlines in the kept head). Returning
  // `keptLines + 1` made a model that obeyed the hint loop on the same window.
  const lines = Array.from({ length: 1200 }, (_, i) => `${i + 1}: const value${i} = ${i};`);
  const readPage = (offset: number): string => lines.slice(offset - 1).join("\n");
  const hintOffset = (out: string): number => Number(/offset=(\d+)/.exec(out)![1]);

  const first = sanitizeToolOutput(readPage(1), "orbloop:read", { args: { path: "C:\\work\\big.ts" } });
  const second = hintOffset(first);
  assert.ok(second > 1 && second < 1200, `first hint must point forward: ${second}`);

  const secondOut = sanitizeToolOutput(readPage(second), "orbloop:read", { args: { path: "C:\\work\\big.ts", offset: second } });
  const third = hintOffset(secondOut);
  assert.ok(third > second, `offset must keep growing: ${second} → ${third}`);
  // …and the page it promised really starts at that line.
  assert.ok(secondOut.startsWith(`${second}: const value${second - 1} =`), secondOut.slice(0, 60));

  const thirdOut = sanitizeToolOutput(readPage(third), "orbloop:read", { args: { path: "C:\\work\\big.ts", offset: third } });
  assert.ok(hintOffset(thirdOut) > third, "the third hop must still advance");
});

test("read：head 里没有换行（压缩成一行的 JSON/JS）时不假装“可继续”", () => {
  const oneLine = `{"a":1,${"\"k\":\"vvvvvvvvvv\",".repeat(2000)}"z":0}`;
  const out = sanitizeToolOutput(oneLine, "orbloop:read", { args: { path: "C:\\work\\min.json" } });
  assert.match(out, /one unbroken line/);
  assert.ok(!/offset=/.test(out), "an offset here would point back at the same line");
  assert.match(out, /char range|cut -c/, "must say how to read further instead");
});

test("不超预算的结果原样通过（标记只在真正裁剪时出现）", () => {
  const small = "x".repeat(500);
  assert.equal(sanitizeToolOutput(small, "orbloop:bash"), small);
  const fitsTokens = "x".repeat(2_000); // ~571 estimated tokens: inside the local budget
  assert.equal(sanitizeToolOutput(fitsTokens, "orbloop:bash"), fitsTokens);
  assert.equal(sanitizeToolOutput("", "orbloop:bash"), "");
  // A CJK page costs ~3.5x the tokens of the same char count → a tighter budget.
  const cjk = "梅花".repeat(3000);
  assert.ok(toolOutputBudgetChars(cjk) < toolOutputBudgetChars("x".repeat(6000)) / 3, "CJK budget must be token-based, not char-based");
  assert.ok(toolOutputBudgetChars(cjk) <= TOOL_OUTPUT_MAX_CHARS);
});

test("体量接近真实的巨大响应（200KB）被有界裁剪且仍可续读", () => {
  const huge = searchPayload(200_000);
  const out = sanitizeToolOutput(huge, "orbloop:curl", { args: CURL_ARGS });
  assert.ok(out.length < huge.length / 4, `must be cut hard: ${out.length} of ${huge.length}`);
  assert.ok(out.length <= TOOL_OUTPUT_MAX_CHARS + 400, `kept body + marker stays near the cap: ${out.length}`);
  assert.match(out, new RegExp(`kept \\d+ of ${huge.length} chars`));
  assert.match(out, /dropped \d+/);
});

test("本地估算对密集文本偏乐观，保留量按 provider 实测成本校核", () => {
  // The budget is enforced through a local estimate; if that estimate were taken
  // at face value a "1,000-token" JSON blob would bill 1,690 provider tokens.
  const payload = searchPayload(50_074);
  const kept = toolOutputBudgetChars(payload);
  assert.ok(kept <= TOOL_OUTPUT_MAX_CHARS, `kept ${kept} must stay under the char ceiling`);
  assert.ok(kept > 1_500, `a 50KB body must still yield a usable slice: ${kept}`);
  const localDensity = estimateOutputTokens(payload) / payload.length;
  assert.ok(localDensity < 0.35, `local estimator is optimistsic on URL-heavy JSON: ${localDensity}`);
  assert.ok(kept * PROVIDER_TOKENS_PER_CHAR.worst <= TOOL_OUTPUT_MAX_TOKENS * 1.15,
    `worst measured density must still fit the budget: ${Math.round(kept * PROVIDER_TOKENS_PER_CHAR.worst)}`);
  assert.ok(kept * PROVIDER_TOKENS_PER_CHAR.avg <= TOOL_OUTPUT_MAX_TOKENS * 1.05,
    `average measured density must fit the budget: ${Math.round(kept * PROVIDER_TOKENS_PER_CHAR.avg)}`);
  // The ratio really does absorb the gap: local estimate of the kept slice ≤ budget.
  assert.ok(estimateOutputTokens(payload.slice(0, kept)) <= TOOL_OUTPUT_MAX_TOKENS / ESTIMATOR_SAFETY_RATIO + 5);
});

test("webfetch 正文提取：去脚本/样式/标签、保留段落行、去重导航页脚", () => {
  const html = `<!doctype html><html><head><title>墨梅 谭维维 经典咏流传 - 搜索</title>
    <style>.r{color:red}</style><script>var tracking = {"a":1};</script></head>
    <body><nav><a href="/web">网页</a><a href="/img">图片</a></nav>
    <div class="result"><h2>墨梅（元代王冕诗作）_百度百科</h2>
      <p>《墨梅》是元代画家、诗人王冕创作的一首七言绝句，收录于其作品集《竹斋集》。</p></div>
    <div class="result"><h2>经典咏流传 墨梅 谭维维</h2>
      <p>2018年2月16日首播 &amp; 由谭维维演唱&#39;墨梅&#39;。</p></div>
    <footer><ul><li>京ICP备12345678号</li><li>京ICP备12345678号</li></ul></footer>
    </body></html>`;
  const text = htmlToReadableText(html);

  assert.ok(text.startsWith("墨梅 谭维维 经典咏流传 - 搜索"), `title line first: ${text.slice(0, 80)}`);
  assert.match(text, /王冕创作的一首七言绝句/);
  assert.match(text, /2018年2月16日首播 & 由谭维维演唱'墨梅'/, "entities decoded, not dropped");
  assert.ok(!/tracking|<script|<style|color:red/.test(text), "no script/style/source leakage");
  assert.ok(!/<[a-z/]/i.test(text), "no markup left");
  // Structure is preserved as lines: the old `\s+ → " "` collapse produced one
  // 30KB line, which is what made "✓ OUT" spray the whole page.
  const lines = text.split("\n");
  assert.ok(lines.length >= 5, `blocks must be separate lines: ${JSON.stringify(lines)}`);
  assert.ok(lines.every((l) => l.length < 120), "no mega-line");
  assert.equal((text.match(/京ICP备12345678号/g) || []).length, 1, "repeated footer entries are deduped");
  assert.equal(decodeHtmlEntities("&lt;a&gt;&nbsp;&#x4E2D;&#25991;&unknown;"), "<a> 中文");
  assert.equal(htmlToReadableText("<div>one</div><div>two</div>", { maxChars: 3 }), "one");
  assert.equal(htmlToReadableText(""), "");
});

// =============================================================================
// Threshold derivation — the replay of the recorded session
// =============================================================================

/**
 * The failing conversation as recorded (turns 0-7; later turns compacted the
 * context, which this additive model does not simulate, so they are excluded).
 * Each step is `[promptTokens, completionTokens, ...toolResultChars]`.
 *
 * `toolResultChars` comes from the transcript's TOOL_RESULT rows, whose output
 * field is logged sliced at 500 chars — so `500` means "at least 500, clipped
 * to the legacy 6,000-char kept window", and only smaller values are true sizes.
 */
const RECORDED: number[][][] = [
  // turn 0: 1 step
  [
    [13178, 209],
  ],
  // turn 1: 8 steps, 13 tool results (all small: repo exploration)
  [
    [13440, 194, 69, 14],
    [13615, 118, 72, 33],
    [13809, 161, 32, 54],
    [14026, 166, 27, 10],
    [14225, 155, 90, 14],
    [14444, 166, 31, 30],
    [14656, 60, 500],
    [14927, 394],
  ],
  // turn 2: 10 steps, 18 tool results — stopped at step 10 (318,260/300,000)
  [
    [15400, 136, 500, 500],
    [16177, 150, 500, 500],
    [19809, 153, 500, 500],
    [24897, 148, 500, 500],
    [29900, 155, 500, 500],
    [34419, 183, 500, 500],
    [39590, 197, 500, 500],
    [44832, 179, 94, 94],
    [45119, 188, 500, 37],
    [46381, 247],
  ],
  // turn 3: 6 steps, 10 tool results — stopped at step 6
  [
    [46364, 195, 500, 500],
    [50114, 257, 500, 500],
    [53686, 129, 52, 15],
    [53867, 189, 500, 31],
    [56509, 178, 500, 37],
    [59331, 110],
  ],
  // turn 4: 4 steps, 6 tool results — completed under the budget
  [
    [59337, 104, 500, 405],
    [60799, 120, 500, 500],
    [62968, 120, 500, 500],
    [64946, 403],
  ],
  // turn 5: 5 steps, 7 tool results — stopped at step 5 (367,370/300,000)
  [
    [65418, 118, 31, 500],
    [67257, 114, 500, 500],
    [73672, 117, 500, 500],
    [78876, 80, 500],
    [81634, 84],
  ],
  // turn 6: 4 steps, 4 tool results — stopped at step 4
  [
    [81640, 80, 500],
    [84398, 105, 500, 500],
    [89374, 84, 500],
    [92136, 109],
  ],
  // turn 7: 4 steps, 6 tool results — stopped at step 4 (393,238/300,000)
  [
    [92142, 109, 500, 500],
    [95327, 105, 500, 500],
    [100701, 105, 500, 500],
    [104640, 109],
  ],
];

/** The provider-billed turn totals as recorded (280-array order). */
const RECORDED_TOTALS = [13387, 114556, 318260, 320929, 248797, 367370, 347926, 393238];
/** Chars per token the local estimator assumes for non-CJK text. */
const LATIN_CHARS_PER_TOKEN = 3.5;

/**
 * Provider tokens each result of one step contributed. The step's measured
 * cost is the prompt delta minus the completion that preceded it; results the
 * log shows clipped at 500 chars share what is left over.
 */
function resultTokens(step: number[], next: number[] | undefined): number[] {
  const [prompt, completion, ...sizes] = step;
  const cost = next ? Math.max(0, next[0] - prompt - completion) : 0;
  if (sizes.length === 0) return [];
  const small = sizes.map((c, i) => (c < 500 ? i : -1)).filter((i) => i >= 0);
  const clipped = sizes.map((c, i) => (c >= 500 ? i : -1)).filter((i) => i >= 0);
  const per = new Array<number>(sizes.length).fill(0);
  let known = 0;
  for (const i of small) { per[i] = sizes[i] / LATIN_CHARS_PER_TOKEN; known += per[i]; }
  const rest = Math.max(0, cost - known);
  if (clipped.length > 0) for (const i of clipped) per[i] = rest / clipped.length;
  return per;
}

/**
 * Replay the conversation the way repl.ts bills it: every step pays its whole
 * prompt plus its completion, and each result stays in the context. `cap`
 * clamps one result's provider cost (null = the legacy, uncapped behaviour).
 */
function replay(cap: number | null): { totals: number[]; maxPrompt: number; ctx: number } {
  let ctx = RECORDED[0][0][0];
  const totals: number[] = [];
  let maxPrompt = 0;
  RECORDED.forEach((turn) => {
    let total = 0;
    for (let k = 0; k < turn.length; k++) {
      const completion = turn[k][1];
      total += ctx + completion;
      maxPrompt = Math.max(maxPrompt, ctx);
      ctx += completion;
      for (const r of resultTokens(turn[k], turn[k + 1])) ctx += cap === null ? r : Math.min(r, cap);
    }
    totals.push(total);
  });
  return { totals, maxPrompt, ctx };
}

test("重放校准：复现实测的每轮 token 总量（误差 <1%），否则模型不能证明任何事", () => {
  const legacy = replay(null);
  legacy.totals.forEach((t, i) => {
    const err = Math.abs(t - RECORDED_TOTALS[i]) / RECORDED_TOTALS[i];
    assert.ok(err < 0.01, `turn ${i}: replay ${Math.round(t)} vs recorded ${RECORDED_TOTALS[i]} (${(err * 100).toFixed(1)}%)`);
  });
  // The recorded failure pattern: five turns over the 300,000 turn budget.
  assert.equal(legacy.totals.filter((t) => t >= TURN_BUDGET).length, 5, "the incident stopped five turns");
  // The standing prompt — re-billed by every step — really did reach ~104k.
  assert.ok(Math.abs(legacy.maxPrompt - 104_640) / 104_640 < 0.01, `standing prompt: ${Math.round(legacy.maxPrompt)}`);
});

test("整场重放：旧上限 5 轮撞线，新上限 0 轮", () => {
  const legacy = replay(null);
  const fixed = replay(TOOL_OUTPUT_MAX_TOKENS);

  assert.equal(fixed.totals.filter((t) => t >= TURN_BUDGET).length, 0, `no turn may hit the budget: ${fixed.totals.map(Math.round)}`);
  assert.ok(Math.max(...fixed.totals) < TURN_BUDGET * 0.85, `worst turn needs headroom: ${Math.round(Math.max(...fixed.totals))}`);
  const sumBefore = RECORDED_TOTALS.reduce((a, b) => a + b, 0);
  const sumAfter = fixed.totals.reduce((a, b) => a + b, 0);
  assert.ok(sumAfter < sumBefore * 0.7, `the same 8 turns must cost ≤70%: ${Math.round(sumAfter)} vs ${sumBefore}`);
  // The standing prompt — what every step of a turn re-bills — is what really
  // decides how many steps fit.
  assert.ok(fixed.maxPrompt < legacy.maxPrompt * 0.65, `standing prompt must shrink: ${Math.round(fixed.maxPrompt)} vs ${legacy.maxPrompt}`);

  console.log(
    `# session replay (turns 0-7): legacy cap = ${sumBefore} tokens, standing prompt ${legacy.maxPrompt};`
    + ` ${TOOL_OUTPUT_MAX_TOKENS}-token cap = ${Math.round(sumAfter)} tokens (${(100 * (1 - sumAfter / sumBefore)).toFixed(1)}% less),`
    + ` standing prompt ${Math.round(fixed.maxPrompt)}; turns over budget 5 → 0`,
  );
  console.log("# per turn: " + RECORDED_TOTALS.map((b, i) => `${i}:${b}→${Math.round(fixed.totals[i])}`).join(" "));
});

test("阈值来自实测：每条结果的上限由整场重放反解，不是拍脑袋", () => {
  // Largest per-result provider budget that keeps every recorded turn inside
  // 300,000. Everything above it re-creates the incident.
  let ceiling = 0;
  for (let cap = 4_000; cap >= 100; cap -= 10) {
    if (replay(cap).totals.every((t) => t < TURN_BUDGET)) { ceiling = cap; break; }
  }
  assert.equal(ceiling, 1_550, `the measured ceiling is 1,550 tokens/result, got ${ceiling}`);
  // At that ceiling the worst turn sits on the line (299,843); we ship 1,000 for
  // ~35% headroom, which also covers the marker and the estimator's optimism.
  assert.ok(TOOL_OUTPUT_MAX_TOKENS <= ceiling * 0.7, `${TOOL_OUTPUT_MAX_TOKENS} must stay ≥30% below ${ceiling}`);
  const atCeiling = Math.max(...replay(ceiling).totals);
  assert.ok(atCeiling > TURN_BUDGET * 0.99, `the ceiling must be tight by definition: ${Math.round(atCeiling)}`);
  // 2,000 tokens/result — the shape the old cap produced — still blows up.
  assert.ok(Math.max(...replay(2_000).totals) > TURN_BUDGET, "the legacy per-result cost must still be reproduced as failing");
});
