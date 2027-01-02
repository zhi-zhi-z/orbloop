// OrbLoop Desktop MVP renderer: plain DOM, no build step, no innerHTML for
// server/model content. Talks only to the tokenized local server + SSE.
"use strict";

const $ = (id) => document.getElementById(id);
const TOKEN = new URLSearchParams(location.search).get("token") || "";
const isElectron = !!(window.desktopShell && window.desktopShell.electron);
let keySeq = 0;
const nextKey = () => `k${++keySeq}`;

const state = {
  sessionId: "",
  sessions: [],
  files: [],
  chat: [],
  history: [],
  liveAssistant: null,
  toolById: new Map(),
  busy: false,
  switching: false,
  viewEpoch: 0,
  queryId: null,
  queryStartedAt: 0,
  status: null,
  usage: null,
  context: null,
  pendingPermissions: [],
  pendingAsks: [],
  permissionEnvOverride: false,
  pendingDelete: null,
  activeFile: null,
  activeView: "files",
  viewer: null,
  connected: false,
  filesTimer: null,
  countdownTimer: null,
  toastTimer: null,
  settings: {
    open: false, loading: false, saving: false, tab: "models",
    data: null, draft: null, error: "", notice: null,
    keyEnv: "", keyValue: "", keyConfirm: null,
    permDraft: "ask", permConfirm: null, permTimer: null,
    tokens: [], tokensLoading: false, tokensError: "", revokingId: "",
  },
};

function h(tag, props, ...children) {
  const e = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = String(v);
      else if (k === "dataset") Object.assign(e.dataset, v);
      else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

async function api(path, body) {
  const res = await fetch(`${path}?token=${encodeURIComponent(TOKEN)}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "X-Desktop-Token": TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { data = { error: `HTTP ${res.status}` }; }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

function toast(msg, ms = 3200) {
  const t = $("toast");
  t.textContent = String(msg);
  t.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function showBanner(msg) {
  const b = $("banner");
  b.textContent = String(msg || "未知错误");
  b.hidden = false;
}
function clearBanner() { $("banner").hidden = true; $("banner").textContent = ""; }

function setConn(text, cls = "") {
  const e = $("conn-state");
  e.textContent = text;
  e.className = `conn ${cls}`;
}

function shorten(s, n = 120) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}
function fmtInt(n) { return Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString("en-US") : "0"; }
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function fmtUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "n/a";
  return `$${v < 0.01 ? v.toFixed(5) : v.toFixed(3)}`;
}
function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
// The ONE workspace the renderer may show: the engine's own root
// (status.workspace.root = getWorkspaceRoot()). There is no renderer-side copy,
// because a copy let the label claim a directory the engine never used.
function workspaceRoot() { return String(state.status?.workspace?.root || ""); }
function relativePath(p) {
  const root = workspaceRoot().replace(/[\\/]+$/, "");
  const s = String(p ?? "");
  if (root && (s === root || s.startsWith(root + "/") || s.startsWith(root + "\\"))) {
    return s.slice(root.length).replace(/^[\\/]+/, "") || s;
  }
  return s;
}
function baseName(p) { return String(p ?? "").split(/[\\/]/).pop() || p; }

// ---- chat model -------------------------------------------------------------
function chatFromHistory(messages) {
  const out = [];
  for (const m of messages || []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      out.push({ kind: "user", key: nextKey(), text: String(m.content ?? "") });
    } else if (m.role === "assistant") {
      const text = String(m.content ?? "");
      if (text.trim()) out.push({ kind: "assistant", key: nextKey(), text });
      if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
        out.push({ kind: "note", key: nextKey(), text: `调用工具：${m.toolCalls.map((tc) => tc?.function?.name || tc?.name || "tool").join(", ")}` });
      }
    } else if (m.role === "tool") {
      out.push({ kind: "tool", key: nextKey(), id: null, name: m.toolName || m.fqn || m.name || "tool", args: null, output: String(m.content ?? ""), success: m.success !== false, running: false });
    } else if (m.role === "system") {
      out.push({ kind: "note", key: nextKey(), text: String(m.content ?? "") });
    }
  }
  return out;
}

function scrollChatIfNearBottom(force = false) {
  const c = $("chat");
  const near = c.scrollHeight - c.scrollTop - c.clientHeight < 140;
  if (force || near) c.scrollTop = c.scrollHeight;
}

function toolCard(item) {
  const cls = item.running ? "running" : item.success === false ? "error" : "success";
  const status = item.running ? "运行中…" : item.success === false ? "失败" : "完成";
  const card = h("div", { class: `tool-card ${cls}`, dataset: { tool: item.id || item.key } },
    h("div", { class: "tool-head" },
      h("span", { class: "tool-dot" }),
      h("span", { class: "tool-name", text: String(item.name || "tool") }),
      h("span", { class: "tool-state", text: status }),
    ),
  );
  if (item.args !== null && item.args !== undefined) {
    let argsText;
    try { argsText = typeof item.args === "string" ? item.args : JSON.stringify(item.args, null, 2); } catch { argsText = String(item.args); }
    card.append(h("details", {}, h("summary", { text: "参数" }), h("pre", { text: shorten(argsText, 5000) })));
  }
  if (item.output !== undefined && item.output !== null && String(item.output).length > 0) {
    card.append(h("details", { open: item.success === false ? true : undefined }, h("summary", { text: item.success === false ? "错误 / 输出" : "输出" }), h("pre", { text: shorten(String(item.output), 10000) })));
  }
  return card;
}

function renderChat() {
  const box = $("messages");
  const c = $("chat");
  const near = c.scrollHeight - c.scrollTop - c.clientHeight < 140;
  box.replaceChildren();
  if (state.chat.length === 0) {
    box.append(h("div", { class: "empty-state" },
      h("h3", { text: "开始一个任务" }),
      h("div", { text: "你会在这里看到流式回复、工具调用与结果。右侧可以查看改动文件与 diff，权限请求会以弹窗出现。" }),
    ));
    return;
  }
  for (const item of state.chat) {
    if (item.kind === "user") {
      box.append(h("div", { class: "msg-row user" }, h("div", { class: "bubble" }, h("div", { class: "bubble-text", text: item.text }))));
    } else if (item.kind === "assistant") {
      const bubble = h("div", { class: `bubble${item.streaming ? " streaming" : ""}` },
        h("div", { class: "msg-meta", text: item.streaming ? "OrbLoop · 生成中…" : "OrbLoop" }),
        h("div", { class: "bubble-text", text: item.text || (item.streaming ? "…" : "") }),
      );
      box.append(h("div", { class: "msg-row assistant", dataset: { key: item.key } }, bubble));
    } else if (item.kind === "note") {
      box.append(h("div", { class: "note-row", text: item.text }));
    } else if (item.kind === "tool") {
      box.append(toolCard(item));
    }
  }
  if (near) c.scrollTop = c.scrollHeight;
}

function appendAssistantDelta(delta) {
  if (!state.liveAssistant) {
    state.liveAssistant = { kind: "assistant", key: nextKey(), text: "", streaming: true };
    state.chat.push(state.liveAssistant);
    renderChat();
    scrollChatIfNearBottom();
  }
  state.liveAssistant.text += String(delta ?? "");
  const node = document.querySelector(`.msg-row.assistant[data-key="${state.liveAssistant.key}"] .bubble-text`);
  if (node) { node.textContent = state.liveAssistant.text; scrollChatIfNearBottom(); }
  else { renderChat(); scrollChatIfNearBottom(); }
}

function finishLiveAssistant(text) {
  if (state.liveAssistant) {
    if (typeof text === "string" && text.length > 0) state.liveAssistant.text = text;
    state.liveAssistant.streaming = false;
    state.liveAssistant = null;
  }
}

function updateComposer() {
  const locked = !!state.busy || !!state.switching;
  $("send-btn").disabled = locked || !$("input").value.trim();
  $("cancel-btn").hidden = !state.busy;
  $("composer-hint").textContent = state.switching ? "正在切换工作区…" : state.busy ? "运行中… 可在右侧查看文件改动，权限请求会弹窗" : "Enter 发送 · Shift+Enter 换行";
}

// ---- sessions / status / files ---------------------------------------------
function renderWorkspace() {
  const root = workspaceRoot();
  $("workspace").textContent = root;
  $("workspace").title = root;
}

function renderSidebar() {
  renderWorkspace();
  const list = $("session-list");
  list.replaceChildren();
  const locked = !!(state.busy || state.switching);
  if (!state.sessions.length) {
    list.append(h("div", { class: "note-row", text: "暂无历史会话" }));
  }
  for (const s of state.sessions) {
    const title = s.title || s.preview || s.id?.slice(0, 12) || "未命名会话";
    const active = s.id === state.sessionId;
    const item = h("button", {
      class: `session-item${active ? " active" : ""}`,
      disabled: locked && !active,
      title: title,
      onclick: () => switchSession(s.id),
    },
      h("div", { class: "s-title" }, h("span", { text: shorten(title, 30) }), h("span", { text: s.resumable ? "●" : "○" })),
      h("div", { class: "s-sub", text: shorten(s.preview || "", 70) }),
      h("div", { class: "s-meta", text: `${s.msgCount ?? 0} 条 · ${fmtTime(s.updatedAt || s.createdAt)}${s.owner?.name ? " · " + s.owner.name : ""}` }),
    );
    const del = h("button", {
      class: "icon-btn danger",
      title: active ? "当前会话不可删除；请先切换或新建会话" : "永久删除此会话（需确认）",
      "aria-label": `删除会话 ${title}`,
      disabled: locked || active,
      text: "删除",
      onclick: () => askDeleteSession(s.id),
    });
    list.append(h("div", { class: "session-row" }, item, h("div", { class: "session-actions" }, del)));
  }
  $("new-session").disabled = locked;
  $("fork-session").disabled = locked || !state.sessionId;
  $("refresh-sessions").disabled = locked;
  const active = state.sessions.find((s) => s.id === state.sessionId);
  const title = active?.title || active?.preview || (state.sessionId ? `会话 ${state.sessionId.slice(0, 12)}` : "新会话");
  $("session-title").textContent = shorten(title, 60);
  $("session-title").title = title;
  $("session-sub").textContent = `${state.sessionId ? state.sessionId.slice(0, 22) : "尚未开始"} · ${relativePath(workspaceRoot())}`;
}
function statusChip(text, cls = "") { return h("span", { class: `chip ${cls}`, text }); }

function renderStatus() {
  const wrap = $("status-chips");
  wrap.replaceChildren();
  const status = state.status || {};
  const provider = status.model?.provider || "";
  const model = status.model?.name || status.model?.model || "";
  wrap.append(statusChip(model ? `${provider ? provider + "/" : ""}${model}` : "模型未配置"));
  const last = state.usage || status.usage?.last || null;
  const cumulative = status.usage?.cumulative || null;
  const lastTokens = Number(last?.totalTokens ?? (typeof last === "number" ? last : 0));
  const cumTokens = Number(cumulative?.totalTokens ?? 0);
  if (lastTokens || cumTokens) wrap.append(statusChip(cumTokens ? `tokens ${fmtInt(cumTokens)}` : `tokens ${fmtInt(lastTokens)}`));
  const ctx = state.context || status.context || {};
  const win = Number(ctx.ctxWin || 0);
  const usage = Number(ctx.ctxUsage || 0);
  if (win > 0) {
    const pct = Math.max(0, Math.min(100, Math.round(usage * 100)));
    const fillCls = pct >= 85 ? "danger" : pct >= 65 ? "warn" : "";
    wrap.append(h("span", { class: "chip ctx-chip", title: `上下文 ${fmtInt(usage * win)} / ${fmtInt(win)}` },
      h("span", { text: "ctx" }),
      h("span", { class: "ctx-track" }, h("span", { class: `ctx-fill ${fillCls}`, style: `width:${pct}%` })),
      h("span", { text: `${pct}%` }),
    ));
  }
  const cost = status.cost || null;
  const limits = status.limits || null;
  if (cost && typeof cost.dayUsd === "number") {
    const cap = Number(limits?.maxDailyUsd || 0);
    wrap.append(statusChip(`cost ${fmtUsd(cost.dayUsd)}${cap > 0 ? " / " + fmtUsd(cap) : ""}`));
  }
  if (status.permissionMode) wrap.append(statusChip(`mode ${status.permissionMode}`));
  if (state.permissionEnvOverride) {
    wrap.append(h("span", {
      class: "chip warn",
      title: "检测到外部环境变量 ORBLOOP_PERMISSION_MODE：它优先于 config.yaml；在设置里保存权限模式只覆盖本次桌面会话及其重启，下次启动桌面仍以该环境变量为准。",
      text: "env 覆盖权限",
    }));
  }
  const busy = state.busy || status.busy;
  wrap.append(statusChip(busy ? (status.state === "reasoning" ? "思考中…" : "运行中…") : "空闲", busy ? "warn" : ""));
  if (status.queued > 0) wrap.append(statusChip(`排队 ${status.queued}`));
}

function fileOpLabel(op) { return String(op || "write"); }

function renderFiles() {
  const list = $("file-list");
  list.replaceChildren();
  if (!state.files.length) {
    list.append(h("div", { class: "note-row", text: "本轮暂无文件改动" }));
    return;
  }
  const files = [...state.files].sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  for (const f of files) {
    const op = fileOpLabel(f.op);
    list.append(h("button", {
      class: `file-item${state.activeFile?.path === f.path ? " active" : ""}`,
      title: f.path,
      onclick: () => openFile(f),
    },
      h("div", { class: "file-name", text: baseName(f.path) }),
      h("div", { class: "file-meta" },
        h("span", { class: `op ${op}`, text: op }),
        h("span", { text: relativePath(f.path) }),
        h("span", { text: fmtSize(f.size) }),
      ),
    ));
  }
}

function switchInspectorTab(view) {
  state.activeView = view === "viewer" ? "viewer" : "files";
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === state.activeView));
  $("file-panel").hidden = state.activeView !== "files";
  $("viewer-panel").hidden = state.activeView !== "viewer";
}

function renderViewer() {
  const head = $("viewer-head");
  const body = $("viewer-body");
  head.replaceChildren();
  body.replaceChildren();
  const v = state.viewer;
  if (!v) {
    body.append(h("div", { class: "note-row", text: "从「改动文件」里选择一个文件查看 diff 或预览。" }));
    return;
  }
  head.append(
    h("div", { class: "viewer-path", text: relativePath(v.path) }),
    h("div", { class: "viewer-source", text: `${v.source || ""}${v.note ? " · " + v.note : ""}` }),
  );
  if (v.loading) { body.append(h("div", { class: "note-row", text: "加载中…" })); return; }
  if (v.kind === "error") { body.append(h("div", { class: "note-row", text: `无法加载：${v.error || "未知错误"}` })); return; }
  if (v.kind === "diff") {
    if (v.note) body.append(h("div", { class: "viewer-note", text: v.note }));
    const pre = h("pre", { class: "diff" });
    const lines = String(v.diff || "").split("\n");
    const cap = 2500;
    for (let i = 0; i < Math.min(lines.length, cap); i++) {
      const line = lines[i];
      const cls = line.startsWith("@@") ? "hunk" : line.startsWith("+++") || line.startsWith("---") ? "meta" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
      pre.append(h("div", { class: `diff-line ${cls}`, text: line }));
    }
    if (lines.length > cap) pre.append(h("div", { class: "diff-line meta", text: `… 仅显示前 ${cap} 行` }));
    body.append(pre);
    return;
  }
  if (v.kind === "preview") {
    const p = v.preview || {};
    if (v.note) body.append(h("div", { class: "viewer-note", text: v.note }));
    if (p.error && p.kind === "missing") { body.append(h("div", { class: "viewer-note", text: `文件不可用：${p.error}` })); return; }
    if (p.isImage && typeof p.dataUrl === "string" && p.dataUrl.startsWith("data:image/")) {
      body.append(h("img", { class: "preview-image", src: p.dataUrl, alt: p.name || "preview" }));
      if (p.truncated) body.append(h("div", { class: "viewer-note", text: "图片较大，已按上限截断显示。" }));
      return;
    }
    if (p.kind === "text") {
      if (p.truncated) body.append(h("div", { class: "viewer-note", text: "文本超过 64KB，仅显示前 64KB。" }));
      body.append(h("pre", { class: "preview", text: String(p.preview ?? "") }));
      return;
    }
    body.append(h("div", { class: "viewer-note", text: String(p.preview || "此文件不支持内联预览。") }));
    return;
  }
  body.append(h("div", { class: "note-row", text: "没有可用视图。" }));
}

function viewerFromPreview(p, note = "") {
  const merged = { ...(p || {}) };
  return { kind: "preview", preview: merged, source: "当前文件预览", note };
}

async function openFile(f) {
  if (!f || !f.path) return;
  const epoch = state.viewEpoch;
  state.activeFile = f;
  state.activeView = "viewer";
  state.viewer = { path: f.path, name: f.name, op: f.op, loading: true, source: "加载中" };
  switchInspectorTab("viewer");
  renderFiles();
  renderViewer();
  const wantedPath = f.path;
  let result = null;
  try {
    const d = await api("/api/file-diff", { path: wantedPath });
    if (d && d.baseline && d.ok && d.diff) {
      result = { kind: "diff", diff: d.diff, source: "会话基线 diff（非 git 也可用）", note: d.truncated ? "diff 已截断" : "" };
    } else if (d && d.baseline && d.ok && d.unchanged) {
      result = { kind: "diff", diff: "", source: "会话基线 diff", note: "自基线以来内容无变化" };
    } else if (d && d.baseline && d.ok === false) {
      result = { kind: "preview", preview: null, source: "会话基线", note: `基线不可用：${d.error || "文件过大/二进制/不可读"}，回退到当前预览`, fallback: true };
    }
  } catch { /* old engine or no baseline: fall through */ }
  if (!result || result.fallback) {
    try {
      const g = await api("/api/git-diff", { path: wantedPath });
      const diff = [g?.staged, g?.worktree].filter(Boolean).join("\n");
      if (diff && diff.trim()) {
        result = { kind: "diff", diff, source: "git diff", note: "当前工作区 vs HEAD（会话前既有改动也包含在内）" };
      }
    } catch { /* not a git repo */ }
  }
  if (!result) {
    try {
      const p = await api("/api/preview", { path: wantedPath });
      result = viewerFromPreview(p, "未找到会话基线/git diff；显示当前文件预览（无法判断改了什么）");
    } catch (e) {
      result = { kind: "error", error: String(e?.message || e), source: "预览" };
    }
  }
  if (state.viewEpoch !== epoch || state.activeFile?.path !== wantedPath) return;
  state.viewer = { path: wantedPath, name: f.name, op: f.op, ...result };
  renderViewer();
}

async function refreshFilesNow() {
  const epoch = state.viewEpoch;
  try {
    const r = await api("/api/files");
    if (state.viewEpoch !== epoch) return;
    state.files = Array.isArray(r.files) ? r.files : [];
    renderFiles();
    if (state.activeFile && !state.files.some((f) => f.path === state.activeFile.path)) {
      // File was deleted or is no longer in the index: keep viewer but flag stale.
      state.viewer = { ...(state.viewer || {}), note: "文件已不在会话文件索引中（可能已删除）" };
      renderViewer();
    }
  } catch { /* index refresh is best-effort */ }
}
function scheduleRefreshFiles() {
  clearTimeout(state.filesTimer);
  state.filesTimer = setTimeout(refreshFilesNow, 250);
}

async function switchSession(id) {
  if (!id || id === state.sessionId) return;
  if (state.switching) { toast("正在切换工作区…"); return; }
  if (state.busy) { toast("当前有任务在运行，先停止后再切换会话"); return; }
  setConn("切换中…");
  try {
    const r = await api("/api/session/switch", { id });
    state.activeFile = null; state.viewer = null; switchInspectorTab("files");
    applySnapshot(r.snapshot, { replaceChat: true });
    clearBanner();
    setConn("已连接", "ok");
  } catch (e) { showBanner(`切换会话失败：${e.message}`); setConn("已连接", "ok"); }
}

async function newSession() {
  if (state.switching) { toast("正在切换工作区…"); return; }
  if (state.busy) { toast("当前有任务在运行，先停止后再新建会话"); return; }
  setConn("新建会话…");
  try {
    const r = await api("/api/session/new", {});
    state.activeFile = null; state.viewer = null; switchInspectorTab("files");
    applySnapshot(r.snapshot, { replaceChat: true });
    clearBanner(); setConn("已连接", "ok");
  } catch (e) { showBanner(`新建会话失败：${e.message}`); setConn("已连接", "ok"); }
}

async function forkSession() {
  if (state.switching) { toast("正在切换工作区…"); return; }
  if (state.busy) { toast("当前有任务在运行，先停止后再分叉"); return; }
  if (!state.sessionId) { toast("当前没有可分叉的会话"); return; }
  setConn("分叉中…");
  try {
    const r = await api("/api/session/fork", {});
    if (!r.result || r.result.ok !== true || !r.result.newSessionId) throw new Error(r.result?.error || "fork failed");
    const newId = r.result.newSessionId;
    const w = await api("/api/session/switch", { id: newId });
    state.activeFile = null; state.viewer = null; switchInspectorTab("files");
    applySnapshot(w.snapshot, { replaceChat: true });
    clearBanner(); setConn("已连接（本地）", "ok");
    toast(`已分叉为 ${newId.slice(0, 18)} 并切换到新会话（原会话保留）`, 4200);
  } catch (e) {
    showBanner(`分叉失败：${e.message}`); setConn("已连接（本地）", "ok");
    // The fork may exist even if switching to it failed; refresh so it is not hidden.
    api("/api/sessions").then((r) => { if (Array.isArray(r.sessions)) { state.sessions = r.sessions; renderSidebar(); } }).catch(() => {});
  }
}

function askDeleteSession(id) {
  if (!id) return;
  if (state.switching) { toast("正在切换工作区…"); return; }
  if (state.busy) { toast("当前有任务在运行，先停止后再删除会话"); return; }
  if (id === state.sessionId) { toast("当前会话不可删除；请先切换或新建会话"); return; }
  const sess = state.sessions.find((x) => x.id === id);
  state.pendingDelete = { id, title: sess?.title || sess?.preview || id.slice(0, 16), msgCount: sess?.msgCount ?? 0 };
  renderModal();
}

function renderDeleteModal(del) {
  const root = $("modal-root");
  const cancel = h("button", { class: "btn-deny", text: "取消（Esc）", onclick: () => { state.pendingDelete = null; renderModal(); } });
  const confirm = h("button", { class: "btn-deny", text: "永久删除", onclick: async () => {
    confirm.disabled = true; cancel.disabled = true;
    try {
      const r = await api("/api/session/delete", { id: del.id });
      state.pendingDelete = null;
      state.sessions = Array.isArray(r.sessions) ? r.sessions : state.sessions.filter((x) => x.id !== del.id);
      renderSidebar(); renderModal();
      toast(`已永久删除会话 ${del.id.slice(0, 16)}`);
    } catch (e) { confirm.disabled = false; cancel.disabled = false; toast(`删除失败：${e.message}`); }
  } });
  const dialog = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "删除会话" },
    h("div", { class: "modal-head" }, h("div", {}, h("div", { class: "modal-title", text: "永久删除这个会话？" }), h("div", { class: "modal-sub", text: del.title || del.id }))),
    h("div", { class: "modal-body" },
      h("div", { class: "caution-box", text: "此操作不可恢复：将删除该会话目录里的 transcript、session-state、meta、checkpoints 与 sidechains。" }),
      h("div", { class: "target-box", text: del.id }),
      h("div", { class: "viewer-note", text: "不会删除工作区里的文件、Git 历史或全局记忆。当前活动会话、正在运行的任务、以及仍被其它实例持有的会话会被拒绝删除。" }),
    ),
    h("div", { class: "modal-foot" }, h("span", { class: "spacer" }), cancel, confirm),
  );
  root.append(h("div", { class: "modal-mask" }, dialog));
}

function applySnapshot(snap, { replaceChat = true } = {}) {
  if (!snap) return;
  if (snap.sessionId) state.sessionId = snap.sessionId;
  if (Array.isArray(snap.sessions)) state.sessions = snap.sessions;
  if (Array.isArray(snap.files)) state.files = snap.files;
  if (snap.status) state.status = snap.status;
  if (snap.status?.context) state.context = snap.status.context;
  if (Array.isArray(snap.history)) state.history = snap.history;
  state.busy = !!snap.busy;
  state.queryId = snap.queryId || null;
  state.pendingPermissions = Array.isArray(snap.pendingPermissions) ? snap.pendingPermissions : [];
  state.pendingAsks = Array.isArray(snap.pendingAsks) ? snap.pendingAsks : [];
  if (typeof snap.permissionEnvOverride === "boolean") state.permissionEnvOverride = snap.permissionEnvOverride;
  state.pendingDelete = null;
  if (replaceChat) {
    state.chat = chatFromHistory(snap.history || []);
    state.liveAssistant = null;
    state.toolById.clear();
  }
  renderSidebar(); renderStatus(); renderChat(); renderFiles(); renderViewer(); updateComposer(); renderModal();
}

// ---- permission / ask modals ------------------------------------------------
function fallbackSummary(req) {
  const args = req.args && typeof req.args === "object" ? req.args : {};
  let target = "";
  if (typeof args.command === "string") target = args.command;
  else if (typeof args.path === "string") target = args.path;
  else if (typeof args.url === "string") target = args.url;
  else { try { target = JSON.stringify(args); } catch { target = String(args); } }
  target = shorten(target, 220);
  return {
    tool: req.tool, title: `Permission: ${String(req.tool || "tool").replace(/^orbloop_/, "")}`,
    risk: req.caution ? "caution" : "dangerous",
    summary: `${String(req.tool || "tool")}: ${target}`,
    target, details: [], preview: null, caution: req.caution || null,
    explicitOnly: !!req.explicitOnly, truncated: false, redacted: false,
  };
}

function clearCountdown() { clearInterval(state.countdownTimer); state.countdownTimer = null; }

function closeModal() { clearCountdown(); $("modal-root").replaceChildren(); }

function activePermission() { return state.pendingPermissions[0] || null; }
function activeAsk() { return state.pendingAsks[0] || null; }

function renderModal() {
  const root = $("modal-root");
  clearCountdown();
  root.replaceChildren();
  const req = activePermission();
  if (req) return renderPermissionModal(req);
  const ask = activeAsk();
  if (ask) return renderAskModal(ask);
  if (state.pendingDelete) return renderDeleteModal(state.pendingDelete);
  return undefined;
}

function renderPermissionModal(req) {
  const s = req.summary || fallbackSummary(req);
  const explicitOnly = !!(req.explicitOnly ?? s.explicitOnly);
  // Issue #59: "all other tools" is a second, dedicated dialog; it names both what
  // it covers (side-effecting curl/docker/db/groups) and what it spares, and cannot
  // be answered with the ordinary "allow once" button.
  const confirmAll = !!req.confirmAll;
  const excludedTools = Array.isArray(req.excludedTools) && req.excludedTools.length
    ? req.excludedTools.join(" / ")
    : "write / edit / rm / bash";
  const includedExamples = Array.isArray(req.includedExamples) && req.includedExamples.length
    ? req.includedExamples.join(" / ")
    : "curl / docker / db / groups";
  const root = $("modal-root");
  const countdown = h("span", { class: "countdown", id: "perm-countdown" });
  const buttons = [];
  const finish = async (allow, scope) => {
    buttons.forEach((b) => { b.disabled = true; });
    try {
      await api("/api/permission", { id: req.id, allow, scope });
      state.pendingPermissions = state.pendingPermissions.filter((p) => p.id !== req.id);
      renderModal();
      if (!allow) toast("已拒绝该工具调用");
    } catch (e) { buttons.forEach((b) => { b.disabled = false; }); toast(`提交失败：${e.message}`); }
  };
  const deny = h("button", { class: "btn-deny", text: "拒绝（Esc）", onclick: () => finish(false) });
  if (confirmAll) {
    const cancel = h("button", { class: "btn-deny", text: "取消（Esc）", onclick: () => finish(false) });
    const confirm = h("button", { class: "btn-allow all", text: "确认放开其它所有工具", onclick: () => finish(true, "all") });
    buttons.push(cancel, confirm);
    const body = h("div", { class: "modal-body" },
      h("div", { class: "caution-box", text: `确认范围：本会话 1 小时内的所有工具，但 ${excludedTools} 除外——这四类仍逐次询问。` }),
      h("div", { class: "caution-box", text: `含 ${includedExamples} 等有副作用的工具（会真的联网、跑容器、改数据库、切换自治）；mkdir 这类未标记危险的写操作本来就不询问。` }),
    );
    const dialog = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "确认放开其它所有工具" },
      h("div", { class: "modal-head" },
        h("div", {}, h("div", { class: "modal-title", text: "确认放开「其它所有工具」？" }), h("div", { class: "modal-sub", text: `由 ${String(req.tool || "工具")} 的授权请求触发；本会话 1 小时内有效` })),
        h("span", { class: "risk-badge dangerous", text: "CONFIRM" }),
      ),
      body,
      h("div", { class: "modal-foot" }, countdown, h("span", { class: "spacer" }), cancel, confirm),
    );
    root.append(h("div", { class: "modal-mask" }, dialog));
    const expiresAtAll = Number(req.expiresAt) || Date.now() + 120_000;
    const tickAll = () => {
      const left = Math.max(0, Math.ceil((expiresAtAll - Date.now()) / 1000));
      countdown.textContent = left > 0 ? `${left}s 后自动拒绝` : "已超时，等待拒绝…";
    };
    tickAll();
    state.countdownTimer = setInterval(tickAll, 500);
    return;
  }
  const once = h("button", { class: "btn-allow", text: "允许一次", onclick: () => finish(true, "one-shot") });
  buttons.push(deny, once);
  const foot = h("div", { class: "modal-foot" }, countdown, h("span", { class: "spacer" }), deny, once);
  if (!explicitOnly) {
    const sess = h("button", { class: "btn-allow session", text: "本会话允许此工具", onclick: () => finish(true, "session") });
    buttons.push(sess);
    foot.append(sess);
    // Issue #59: no "all other tools" offer while write/edit/rm/bash ask (and the
    // engine sends allowAll:false for them); choosing it opens a confirm dialog.
    if (req.allowAll !== false) {
      const all = h("button", { class: "btn-allow all", text: "其它所有工具（本会话，需再确认）", onclick: () => finish(true, "all") });
      buttons.push(all);
      foot.append(all);
    }
  }
  const body = h("div", { class: "modal-body" });
  if (s.caution || req.caution) body.append(h("div", { class: "caution-box", text: `⚠ ${s.caution || req.caution}` }));
  if (explicitOnly) body.append(h("div", { class: "explicit-box", text: "此操作被 caution 策略标记：必须每次明确批准，不能“本会话始终允许”。" }));
  if (s.target) {
    body.append(h("div", { class: "target-label", text: s.risk === "caution" ? "需要确认的目标" : "目标" }));
    body.append(h("div", { class: "target-box", text: s.target }));
  }
  if (Array.isArray(s.details) && s.details.length) {
    const dl = h("dl", { class: "detail-grid" });
    for (const d of s.details) { dl.append(h("dt", { text: d.label }), h("dd", { text: d.value })); }
    body.append(dl);
  }
  if (s.preview) body.append(h("pre", { class: "modal-preview", text: s.preview }));
  if (s.redacted || s.truncated) body.append(h("div", { class: "viewer-note", text: `${s.redacted ? "敏感字段已脱敏。" : ""}${s.truncated ? "预览已截断。" : ""}` }));
  const dialog = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "权限确认" },
    h("div", { class: "modal-head" },
      h("div", {}, h("div", { class: "modal-title", text: s.title || "需要权限" }), h("div", { class: "modal-sub", text: s.summary || String(req.tool || "") })),
      h("span", { class: `risk-badge ${s.risk === "caution" ? "caution" : "dangerous"}`, text: s.risk === "caution" ? "CAUTION" : "DANGEROUS" }),
    ),
    body, foot,
  );
  root.append(h("div", { class: "modal-mask" }, dialog));
  const expiresAt = Number(req.expiresAt) || Date.now() + 120_000;
  const tick = () => {
    const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    countdown.textContent = left > 0 ? `${left}s 后自动拒绝` : "已超时，等待拒绝…";
  };
  tick();
  state.countdownTimer = setInterval(tick, 500);
}

function renderAskModal(req) {
  const root = $("modal-root");
  const questions = Array.isArray(req.questions) ? req.questions : [];
  const controls = [];
  const body = h("div", { class: "modal-body" });
  if (req.context) body.append(h("div", { class: "note-row", text: String(req.context) }));
  for (const q of questions) {
    const options = Array.isArray(q.options) ? q.options : [];
    const wrap = h("div", { class: "ask-q" });
    wrap.append(h("label", { text: q.question || q.id || "问题" }));
    if (options.length) {
      const sel = h("select", { "aria-label": q.question || "选项" }, h("option", { value: "", text: "请选择…" }));
      options.forEach((o, i) => sel.append(h("option", { value: String(i), text: String(o) })));
      const ta = h("textarea", { rows: "2", placeholder: "补充或自定义回答（可选）" });
      wrap.append(sel, ta);
      controls.push({ q, sel, ta, options });
    } else {
      const ta = h("textarea", { rows: "3", placeholder: "输入回答" });
      wrap.append(ta);
      controls.push({ q, sel: null, ta, options });
    }
    body.append(wrap);
  }
  const finish = async (cancelled) => {
    let answers = [];
    if (!cancelled) {
      for (const c of controls) {
        const custom = c.ta.value.trim();
        const idx = c.sel && c.sel.value !== "" ? Number(c.sel.value) : -1;
        const answer = custom || (idx >= 0 ? String(c.options[idx]) : "");
        if (!answer) { toast("请回答每个问题，或选择跳过"); return; }
        answers.push({ id: c.q.id || "q", answer, ...(idx >= 0 && !custom ? { optionIndex: idx } : {}) });
      }
    }
    try {
      await api("/api/ask", cancelled ? { id: req.id, cancelled: true } : { id: req.id, answers });
      state.pendingAsks = state.pendingAsks.filter((a) => a.id !== req.id);
      renderModal();
    } catch (e) { toast(`提交失败：${e.message}`); }
  };
  const skip = h("button", { class: "btn-deny", text: "跳过（Esc）", onclick: () => finish(true) });
  const submit = h("button", { class: "btn-allow", text: "提交回答", onclick: () => finish(false) });
  const dialog = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "Agent 提问" },
    h("div", { class: "modal-head" }, h("div", {}, h("div", { class: "modal-title", text: "Agent 需要你回答" }), h("div", { class: "modal-sub", text: "模型调用 ask_user 等待你的输入" }))),
    body,
    h("div", { class: "modal-foot" }, h("span", { class: "spacer" }), skip, submit),
  );
  root.append(h("div", { class: "modal-mask" }, dialog));
}

// ---- notifications ----------------------------------------------------------
function notifyHidden(title, body) {
  if (isElectron || !document.hidden) return;
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      new Notification(title, { body: shorten(body, 180) });
    }
  } catch { /* notification is best-effort */ }
}

function setupNotificationButton() {
  const btn = $("enable-notifications");
  if (isElectron || typeof Notification === "undefined") { btn.hidden = true; return; }
  btn.hidden = Notification.permission !== "default";
  btn.onclick = async () => {
    try { await Notification.requestPermission(); } catch { /* denied */ }
    btn.hidden = true;
  };
}

// ---- engine events ----------------------------------------------------------
function handleEngineEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  switch (ev.type) {
    case "ready":
      if (ev.sessionId) state.sessionId = String(ev.sessionId);
      renderSidebar();
      break;
    case "history":
      state.history = Array.isArray(ev.messages) ? ev.messages : [];
      if (!state.busy) {
        state.chat = chatFromHistory(state.history);
        state.liveAssistant = null;
        state.toolById.clear();
        renderChat();
      }
      break;
    case "session_list":
      state.sessions = Array.isArray(ev.sessions) ? ev.sessions : [];
      renderSidebar();
      break;
    case "files":
      state.files = Array.isArray(ev.files) ? ev.files : [];
      renderFiles();
      break;
    case "status":
      state.status = ev;
      if (ev.context) state.context = ev.context;
      renderStatus();
      renderWorkspace();
      break;
    case "usage":
      state.usage = ev;
      if (typeof ev.ctxUsage === "number") state.context = { ctxUsage: ev.ctxUsage, ctxWin: ev.ctxWin || state.context?.ctxWin || 0 };
      renderStatus();
      break;
    case "context":
      state.context = ev;
      renderStatus();
      break;
    case "state":
      if (ev.state === "idle") { state.busy = false; state.queryId = null; updateComposer(); renderSidebar(); }
      renderStatus();
      break;
    case "text_delta":
      appendAssistantDelta(ev.delta);
      break;
    case "tool_use_start": {
      finishLiveAssistant();
      const item = { kind: "tool", key: nextKey(), id: ev.id, name: ev.name || "tool", args: null, output: undefined, success: undefined, running: true };
      state.toolById.set(ev.id, item);
      state.chat.push(item);
      renderChat();
      scrollChatIfNearBottom(true);
      break;
    }
    case "tool_use_stop": {
      const item = state.toolById.get(ev.id);
      if (item) { item.args = ev.args ?? ev.parsedArgs ?? null; item.name = ev.name || item.name; renderChat(); }
      break;
    }
    case "tool_result": {
      let item = state.toolById.get(ev.toolCallId);
      if (!item) {
        item = { kind: "tool", key: nextKey(), id: ev.toolCallId, name: ev.name || ev.fqn || "tool", args: null, running: false };
        state.toolById.set(ev.toolCallId, item);
        state.chat.push(item);
      }
      item.name = ev.name || ev.fqn || item.name;
      item.success = !!ev.success;
      item.output = ev.success ? ev.output : (ev.error || ev.output || "failed");
      item.running = false;
      renderChat();
      scrollChatIfNearBottom();
      scheduleRefreshFiles();
      break;
    }
    case "file_written":
      scheduleRefreshFiles();
      if (state.activeFile && state.activeFile.path === ev.path) {
        // Re-open after the batch settles, not for every intermediate event.
        clearTimeout(state.filesTimer);
        state.filesTimer = setTimeout(() => { if (state.activeFile) openFile(state.activeFile); }, 450);
      }
      break;
    case "permission_request":
      if (!state.pendingPermissions.some((p) => p.id === ev.id)) state.pendingPermissions.push(ev);
      renderModal(); renderSidebar();
      notifyHidden("OrbLoop — 需要权限", (ev.summary?.title || ev.tool || "permission") + (ev.summary?.target ? `：${ev.summary.target}` : ""));
      break;
    case "permission_resolved":
      state.pendingPermissions = state.pendingPermissions.filter((p) => p.id !== ev.id);
      renderModal();
      break;
    case "permission_timeout":
      state.pendingPermissions = state.pendingPermissions.filter((p) => p.id !== ev.id);
      renderModal(); toast("权限请求超时，已自动拒绝");
      break;
    case "ask_request":
      if (!state.pendingAsks.some((a) => a.id === ev.id)) state.pendingAsks.push(ev);
      renderModal();
      notifyHidden("OrbLoop — 需要你的回答", ev.questions?.[0]?.question || "Agent 在等待你的输入");
      break;
    case "ask_timeout":
      state.pendingAsks = state.pendingAsks.filter((a) => a.id !== ev.id);
      renderModal();
      break;
    case "done": {
      finishLiveAssistant(ev.text);
      const wasBusy = state.busy;
      state.busy = false; state.queryId = null;
      if (ev.cancelled) state.chat.push({ kind: "note", key: nextKey(), text: "已停止本轮运行。" });
      renderChat(); renderSidebar(); updateComposer(); renderStatus();
      scheduleRefreshFiles();
      api("/api/status").then((r) => { if (r.status) { state.status = r.status; if (r.status.context) state.context = r.status.context; renderStatus(); } }).catch(() => {});
      api("/api/sessions").then((r) => { if (Array.isArray(r.sessions)) { state.sessions = r.sessions; renderSidebar(); } }).catch(() => {});
      if (wasBusy) notifyHidden("OrbLoop — 已完成", ev.text || "本轮运行结束");
      break;
    }
    case "error": {
      state.chat.push({ kind: "note", key: nextKey(), text: `⚠ ${ev.message || "engine error"}` });
      renderChat();
      if (state.busy && (!ev.id || ev.id === state.queryId)) { state.busy = false; state.queryId = null; finishLiveAssistant(); }
      updateComposer(); renderStatus(); renderSidebar();
      showBanner(ev.message || "engine error");
      break;
    }
    case "notify":
      toast(ev.message || "notify");
      notifyHidden("OrbLoop", ev.message || "通知");
      break;
    case "permission-reset":
      if (ev.ok) {
        toast("引擎已重启，授权撤销已生效");
        if (state.settings.open && state.settings.tab === "auth") void loadPermissionTokens();
      } else {
        toast(`授权撤销后的引擎重启失败：${ev.error || "未知错误"}`);
      }
      break;
    default:
      break;
  }
}

function connectEvents() {
  let es;
  try { es = new EventSource(`/events?token=${encodeURIComponent(TOKEN)}`); }
  catch (e) { setConn(`SSE 不可用：${e.message}`, "bad"); return; }
  es.onopen = () => { state.connected = true; setConn("已连接（本地）", "ok"); };
  es.onmessage = (msg) => {
    let data;
    try { data = JSON.parse(msg.data); } catch { return; }
    if (data.kind === "snapshot") {
      if (!state.busy || !data.snapshot?.busy) applySnapshot(data.snapshot, { replaceChat: !state.busy });
      else { state.sessions = data.snapshot.sessions || state.sessions; state.status = data.snapshot.status || state.status; renderSidebar(); renderStatus(); }
    } else if (data.kind === "event") {
      handleEngineEvent(data.event);
    } else if (data.kind === "engine_exit") {
      state.busy = false; state.queryId = null;
      if (data.snapshot) state.sessions = data.snapshot.sessions || state.sessions;
      setConn("engine 已退出", "bad");
      showBanner("engine 进程已退出，可切换会话或刷新重连。");
      renderSidebar(); updateComposer(); renderStatus();
    }
  };
  es.onerror = () => { state.connected = false; setConn("连接中断，重连中…", "bad"); };
  state.sse = es;
}

// ---- workspace switch (Electron only) ---------------------------------------
// The renderer can NEVER hand a path to the main process: clicking this button
// only asks the native dialog to open, and main decides what the new workspace
// is. `desktop:web` (no Electron) shows the path read-only instead.
function setupWorkspaceSwitch() {
  const btn = $("switch-workspace");
  const pick = window.desktopShell && window.desktopShell.pickWorkspace;
  if (!isElectron || typeof pick !== "function") { btn.hidden = true; btn.onclick = null; return; }
  btn.hidden = false;
  btn.onclick = async () => {
    if (state.switching) { toast("正在切换工作区…"); return; }
    if (state.busy) { toast("运行中，先停止再切换工作区"); return; }
    state.switching = true;
    btn.disabled = true;
    updateComposer(); renderSidebar();
    try {
      const r = await pick();
      if (!r || r.canceled) return;
      if (!r.ok) { toast(`切换失败：${r.error || "这个目录不能作为工作区"}`); return; }
      state.pendingPermissions = [];
      state.pendingAsks = [];
      // Old-workspace file view/diff and any pending file refresh timer must not
      // leak into the new workspace; bump the epoch so in-flight fetches drop.
      state.activeFile = null;
      state.viewer = null;
      state.usage = null;
      state.context = null;
      clearTimeout(state.filesTimer);
      state.filesTimer = null;
      state.viewEpoch = (state.viewEpoch || 0) + 1;
      switchInspectorTab("files");
      if (r.snapshot) applySnapshot(r.snapshot, { replaceChat: true });
      clearBanner();
      toast(`工作区已切换：${r.workspace || workspaceRoot()}`);
    } catch (e) {
      toast(`切换失败：${e.message}`);
    } finally {
      state.switching = false;
      btn.disabled = false;
      updateComposer(); renderSidebar();
    }
  };
}

// ---- settings: model providers + API key -----------------------------------
// Model/provider config mirrors the CLI /switch page's fields (providers with a
// `${ENV_VAR}` key reference + per-agent modelOverrides) and is read/written via
// the engine's config_get/config_set. The key value itself is never read back:
// the API Key tab only writes it to the current workspace's .env through
// config_set.envVars, then restarts the engine with `continue` (same session).
const SETTINGS_PRESETS = [
  { label: "DeepSeek", name: "deepseek", type: "openai", baseUrl: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY", models: ["deepseek-v4-flash", "deepseek-v4-pro"] },
  { label: "OpenAI", name: "openai", type: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", models: [] },
  { label: "硅基流动", name: "siliconflow", type: "openai", baseUrl: "https://api.siliconflow.cn/v1", apiKeyEnv: "SILICONFLOW_API_KEY", models: [] },
  { label: "通义千问", name: "qwen", type: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKeyEnv: "DASHSCOPE_API_KEY", models: [] },
  { label: "智谱", name: "zhipu", type: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKeyEnv: "ZHIPU_API_KEY", models: [] },
  { label: "Moonshot", name: "moonshot", type: "openai", baseUrl: "https://api.moonshot.cn/v1", apiKeyEnv: "MOONSHOT_API_KEY", models: ["kimi-k2.6", "kimi-k2.7-code"] },
];
const SETTINGS_AGENTS = [
  { id: "builtin:coordinator", name: "Coordinator", desc: "主推理（协调者）" },
  { id: "Worker", name: "Worker", desc: "工具执行 / 子任务" },
  { id: "Specialist", name: "Specialist", desc: "技能专用" },
];
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function settingsClone(o) { try { return JSON.parse(JSON.stringify(o || {})); } catch { return {}; } }

function renderSettings() {
  const root = $("settings-root");
  clearInterval(state.settings.permTimer);
  state.settings.permTimer = null;
  root.replaceChildren();
  const st = state.settings;
  if (!st.open) return;
  const paths = (st.data && st.data.paths) || {};
  const switchTab = (tab) => {
    st.tab = tab; st.notice = null; st.keyConfirm = null; st.permConfirm = null;
    renderSettings();
    if (tab === "auth") void loadPermissionTokens();
  };
  const dialog = h("div", { class: "settings-modal", role: "dialog", "aria-modal": "true", "aria-label": "设置" });
  const head = h("div", { class: "settings-head" },
    h("div", { class: "settings-head-row" },
      h("div", {},
        h("div", { class: "settings-title", text: "设置" }),
        h("div", { class: "settings-sub", text: `模型与供应商 · API Key · 权限 · 授权 · 仅当前工作区${paths.workspace ? "：" + paths.workspace : ""}` }),
      ),
      h("button", { class: "settings-close", text: "关闭（Esc）", onclick: closeSettings }),
    ),
    h("div", { class: "settings-tabs" },
      h("button", { class: `settings-tab${st.tab === "models" ? " active" : ""}`, text: "模型与供应商", onclick: () => switchTab("models") }),
      h("button", { class: `settings-tab${st.tab === "key" ? " active" : ""}`, text: "API Key", onclick: () => switchTab("key") }),
      h("button", { class: `settings-tab${st.tab === "permissions" ? " active" : ""}`, text: "权限", onclick: () => switchTab("permissions") }),
      h("button", { class: `settings-tab${st.tab === "auth" ? " active" : ""}`, text: "本会话授权", onclick: () => switchTab("auth") }),
    ),
  );
  dialog.append(head);
  const body = h("div", { class: "settings-body" });
  if (st.notice) body.append(h("div", { class: `settings-notice ${st.notice.kind === "ok" ? "ok" : "bad"}`, text: st.notice.text }));
  if (st.loading) {
    body.append(h("div", { class: "settings-note", text: "正在读取配置…" }));
  } else if (st.error) {
    body.append(h("div", { class: "settings-notice bad", text: st.error }));
    body.append(h("div", { class: "settings-actions" }, h("button", { class: "ghost", text: "重试", onclick: () => openSettings() })));
  } else if (st.tab === "key") {
    renderSettingsKeyTab(body);
  } else if (st.tab === "permissions") {
    renderSettingsPermissionsTab(body);
  } else if (st.tab === "auth") {
    renderSettingsAuthTab(body);
  } else {
    renderSettingsModelsTab(body);
  }
  dialog.append(body);
  const mask = h("div", { class: "modal-mask settings-mask", onclick: (e) => { if (e.target === mask) closeSettings(); } }, dialog);
  root.append(mask);
  if (st.tab === "auth") startPermissionCountdownTick();
  // Default action on the bypass confirmation is Cancel: focus it (also works
  // for keyboard users; Esc cancels the confirmation, not the whole modal).
  if (st.permConfirm && st.permConfirm.mode === "bypass") {
    const cancelBtn = root.querySelector(".bypass-confirm button");
    if (cancelBtn) cancelBtn.focus();
  }
}

function settingsInput(value, onInput, opts = {}) {
  const inp = h("input", { type: opts.type || "text", placeholder: opts.placeholder || "", autocomplete: "off" });
  inp.value = value ?? "";
  inp.addEventListener("input", () => onInput(inp.value));
  return inp;
}
function settingsTextarea(value, onInput, placeholder) {
  const ta = h("textarea", { placeholder: placeholder || "", rows: "3" });
  ta.value = value ?? "";
  ta.addEventListener("input", () => onInput(ta.value));
  return ta;
}
function settingsField(label, control, full = false) {
  return h("div", { class: `settings-field${full ? " full" : ""}` }, h("label", { text: label }), control);
}

function renderSettingsModelsTab(body) {
  const st = state.settings;
  const draft = st.draft;
  if (!draft) return;
  if (!Array.isArray(draft.providers)) draft.providers = [];
  if (!draft.modelOverrides || typeof draft.modelOverrides !== "object") draft.modelOverrides = {};
  const paths = (st.data && st.data.paths) || {};

  body.append(h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title", text: "供应商" }),
    h("div", { class: "settings-hint", text: "这里只填「密钥环境变量名」（如 DEEPSEEK_API_KEY），不在这里存 Key 明文；Key 请到「API Key」页填写，会写进当前工作区的 .env。保存后配置写入 .orbloop/config.yaml。" }),
  ));

  for (let i = 0; i < draft.providers.length; i++) {
    const p = draft.providers[i];
    const headName = h("span", { class: "provider-name", text: p.name || "(未命名供应商)" });
    const nameInput = settingsInput(p.name, (v) => { p.name = v; headName.textContent = v || "(未命名供应商)"; }, { placeholder: "供应商名称，例如 deepseek" });
    const typeSel = h("select", {},
      ...["openai", "deepseek", "anthropic", "ollama"].map((t) => h("option", { value: t, text: t })),
    );
    const currentType = String(p.type || "openai");
    if (!["openai", "deepseek", "anthropic", "ollama"].includes(currentType)) {
      // Existing config with a type this build does not know: show it verbatim
      // instead of silently coercing it to openai.
      typeSel.append(h("option", { value: currentType, text: `${currentType}（当前配置）` }));
    }
    typeSel.value = currentType;
    typeSel.addEventListener("change", () => { p.type = typeSel.value; });
    const baseInput = settingsInput(p.baseUrl, (v) => { p.baseUrl = v; }, { placeholder: "https://api.deepseek.com" });
    const envInput = settingsInput(p.apiKeyEnv, (v) => { p.apiKeyEnv = v.trim(); }, { placeholder: "DEEPSEEK_API_KEY" });
    const modelsTa = settingsTextarea((p.models || []).join("\n"), (v) => { p.models = v.split(/\r?\n/).map((x) => x.trim()).filter(Boolean); }, "每行一个模型名，例如 deepseek-v4-flash");
    const card = h("div", { class: "provider-card" },
      h("div", { class: "provider-head" },
        headName,
        h("span", { class: "spacer" }),
        h("div", { class: "provider-actions" },
          h("button", { class: "ghost mini", text: "复制", onclick: () => {
            let n = (p.name || "provider") + "-copy";
            let k = 2;
            while (draft.providers.some((x) => x.name === n)) n = `${p.name || "provider"}-copy${k++}`;
            draft.providers.push({ ...p, name: n, models: [...(p.models || [])] });
            renderSettings();
          } }),
          h("button", { class: "danger-ghost", text: "删除", onclick: () => {
            if (draft.providers.length <= 1) { toast("至少保留一个供应商"); return; }
            draft.providers.splice(i, 1);
            renderSettings();
          } }),
        ),
      ),
      h("div", { class: "settings-grid" },
        settingsField("名称", nameInput),
        settingsField("类型", typeSel),
        settingsField("Base URL", baseInput),
        settingsField("密钥环境变量名（存为 ${名称} 引用）", envInput),
        settingsField("模型列表", modelsTa, true),
      ),
    );
    if (p.hasLiteralApiKey && !p.apiKeyEnv) {
      card.append(h("div", { class: "settings-hint", text: "⚠ 配置里已有字面量密钥（不会显示、不会覆盖）；填入上面的环境变量名并保存后，会改用 .env 引用。" }));
    }
    body.append(card);
  }

  const presetRow = h("div", { class: "preset-row" });
  for (const preset of SETTINGS_PRESETS) {
    presetRow.append(h("button", {
      class: "preset-btn", text: `+ ${preset.label}`,
      onclick: () => {
        if (draft.providers.some((x) => x.name === preset.name)) { toast(`供应商「${preset.name}」已存在`); return; }
        draft.providers.push({ name: preset.name, type: preset.type, baseUrl: preset.baseUrl, apiKeyEnv: preset.apiKeyEnv, models: [...preset.models], hasLiteralApiKey: false });
        renderSettings();
      },
    }));
  }
  presetRow.append(h("button", {
    class: "preset-btn", text: "+ 自定义",
    onclick: () => {
      let n = "new-provider"; let k = 2;
      while (draft.providers.some((x) => x.name === n)) n = `new-provider-${k++}`;
      draft.providers.push({ name: n, type: "openai", baseUrl: "https://api.example.com/v1", apiKeyEnv: "NEW_PROVIDER_API_KEY", models: [], hasLiteralApiKey: false });
      renderSettings();
    },
  }));
  body.append(h("div", { class: "settings-section" }, h("div", { class: "settings-section-title", text: "添加供应商" }), presetRow));

  const agentsSection = h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title", text: "按 Agent 选择模型" }),
    h("div", { class: "settings-hint", text: "每个 Agent 单独选模型；不选则使用第一个可用供应商 + 默认模型。切换供应商后记得给对应 Agent 选上新模型。" }),
  );
  for (const agent of SETTINGS_AGENTS) {
    const override = draft.modelOverrides[agent.id] || null;
    const sel = h("select", { "aria-label": `${agent.name} 模型` }, h("option", { value: "", text: "— 默认（第一个可用供应商 + 默认模型）—" }));
    for (const p of draft.providers) {
      if (!p.name) continue;
      const group = h("optgroup", { label: p.name });
      for (const m of (p.models || [])) group.append(h("option", { value: `${p.name}/${m}`, text: `${p.name} / ${m}` }));
      if (p.models && p.models.length) sel.append(group);
    }
    const currentVal = override ? `${override.provider}/${override.model}` : "";
    sel.value = currentVal;
    if (sel.value !== currentVal) {
      // Existing override points at a provider/model no longer listed; show it so it is not silently lost.
      if (currentVal) sel.append(h("option", { value: currentVal, text: `${currentVal}（当前配置）` }));
      sel.value = currentVal;
    }
    sel.addEventListener("change", () => {
      const v = sel.value;
      if (!v) { delete draft.modelOverrides[agent.id]; return; }
      const idx = v.indexOf("/");
      const provider = v.slice(0, idx);
      const model = v.slice(idx + 1);
      draft.modelOverrides[agent.id] = { ...(draft.modelOverrides[agent.id] || {}), provider, model };
    });
    agentsSection.append(h("div", { class: "agent-row" },
      h("div", { class: "agent-name" }, agent.name, h("small", { text: agent.desc })),
      sel,
    ));
  }
  body.append(agentsSection);

  const saveBtn = h("button", { class: "primary", text: st.saving ? "保存并重启引擎中…" : "保存并应用（重启引擎，保留当前会话）", disabled: st.saving, onclick: saveSettingsModels });
  body.append(h("div", { class: "settings-actions" },
    saveBtn,
    h("span", { class: "spacer" }),
    h("span", { class: "settings-hint", text: paths.configPath ? `写入：${paths.configPath}` : "" }),
  ));
}

function renderSettingsKeyTab(body) {
  const st = state.settings;
  const data = st.data || {};
  const cfg = data.config || {};
  const keyStatus = data.keyStatus || {};
  const paths = data.paths || {};
  const providers = Array.isArray(cfg.providers) ? cfg.providers : [];

  body.append(h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title", text: "写入位置（最保守：仅当前工作区）" }),
    h("div", { class: "settings-note" },
      h("div", { text: `工作区：${paths.workspace || ""}` }),
      h("div", { text: `.env：${paths.envPath || ""}` }),
      h("div", { text: `config.yaml：${paths.configPath || ""}` }),
      h("div", { class: "settings-hint", text: "Key 只写入当前工作区的 .env（引擎 writePrivateFile 0600）；不写用户级 ~/.orbloop；不显示、不回传、不写日志。" }),
    ),
  ));

  const statusSection = h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title", text: "各供应商密钥状态" }),
  );
  if (!providers.length) statusSection.append(h("div", { class: "settings-note", text: "还没有供应商，请先到「模型与供应商」页配置。" }));
  for (const p of providers) {
    let badge;
    if (p.hasLiteralApiKey && !p.apiKeyEnv) {
      badge = h("span", { class: "key-badge warn", text: "配置里有字面量密钥（不显示）" });
    } else if (!p.apiKeyEnv) {
      badge = h("span", { class: "key-badge warn", text: "未填环境变量名" });
    } else {
      const s = keyStatus[p.apiKeyEnv] || {};
      if (s.inProcessEnv) badge = h("span", { class: "key-badge ok", text: "已设置（环境变量，优先）" });
      else if (s.inEnvFile) badge = h("span", { class: "key-badge ok", text: "已设置（.env）" });
      else badge = h("span", { class: "key-badge warn", text: "未设置" });
    }
    statusSection.append(h("div", { class: "key-row" },
      h("span", { class: "key-provider", text: p.name || "(未命名)" }),
      h("span", { class: "key-env", text: p.apiKeyEnv ? "${" + p.apiKeyEnv + "}" : (p.hasLiteralApiKey ? "（字面量，已隐藏）" : "（未配置）") }),
      badge,
    ));
  }
  body.append(statusSection);

  const withEnv = providers.filter((p) => p.apiKeyEnv);
  const formSection = h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title", text: "设置 / 更换 API Key" }),
  );
  if (!withEnv.length) {
    formSection.append(h("div", { class: "settings-note", text: "没有可写 Key 的供应商：请先到「模型与供应商」页给供应商填上「密钥环境变量名」（如 DEEPSEEK_API_KEY）并保存。" }));
  } else {
    if (!withEnv.some((p) => p.apiKeyEnv === st.keyEnv)) st.keyEnv = withEnv[0].apiKeyEnv;
    const provSel = h("select", { "aria-label": "选择供应商" },
      ...withEnv.map((p) => h("option", { value: p.apiKeyEnv, text: `${p.name} → \${${p.apiKeyEnv}}` })),
    );
    provSel.value = st.keyEnv;
    provSel.addEventListener("change", () => { st.keyEnv = provSel.value; st.keyConfirm = null; st.keyValue = ""; renderSettings(); });
    const keyInp = settingsInput(st.keyValue, (v) => { st.keyValue = v; }, { type: "password", placeholder: "粘贴 sk- 开头的 Key（不会回显已保存值）" });
    keyInp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); askConfirmKey(); } });
    const askBtn = h("button", { class: "primary", text: "保存 Key…", onclick: askConfirmKey });
    formSection.append(h("div", { class: "settings-hint", text: "选供应商后粘贴新 Key。保存时先弹出确认（写明目标 .env 路径），确认后写入并重启引擎；.env 不会覆盖启动器已有的同名环境变量，所以本次桌面会话也会同步使用新值。" }));
    formSection.append(h("div", { class: "key-form" },
      settingsField("供应商 → 环境变量", provSel),
      settingsField("新的 API Key", keyInp),
      askBtn,
    ));
    if (st.keyConfirm) {
      const kc = st.keyConfirm;
      formSection.append(h("div", { class: "confirm-strip" },
        h("div", { text: `确认把 ${kc.envVar} 写入下面这个文件？（只影响当前工作区；同名旧值会被替换）` }),
        h("span", { class: "path", text: paths.envPath || "(当前工作区 .env)" }),
        h("div", { class: "settings-hint", text: "Key 值不会显示在页面/日志/发送内容里；写入后引擎立即重启并保留当前会话。" }),
        h("div", { class: "settings-actions" },
          h("button", { class: "primary", text: st.saving ? "写入中…" : "确认写入", disabled: st.saving, onclick: confirmSaveKey }),
          h("button", { class: "ghost", text: "取消", disabled: st.saving, onclick: () => { st.keyConfirm = null; renderSettings(); } }),
        ),
      ));
    }
  }
  body.append(formSection);
}

const PERMISSION_MODE_OPTIONS = [
  { id: "ask", title: "ask（默认，最安全）", desc: "每次危险工具（bash、写文件、curl 等）都先弹窗询问；后台/无交互运行时默认拒绝。" },
  { id: "accept-edits", title: "accept-edits", desc: "自动允许工作区内的文件编辑（write / edit / mkdir）；bash、联网、容器等其它工具仍需确认。" },
  { id: "bypass", title: "bypass（高风险）", desc: "自动放行所有权限询问；系统路径写入保护、危险命令分类等硬性保护仍在，但不是沙箱，等于把本机交给模型。" },
];

function fmtCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  if (total <= 0) return "已过期";
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs} 小时 ${mins} 分 ${secs} 秒`;
  if (mins > 0) return `${mins} 分 ${secs} 秒`;
  return `${secs} 秒`;
}

function renderSettingsPermissionsTab(body) {
  const st = state.settings;
  const data = st.data || {};
  const cfg = data.config || {};
  const paths = data.paths || {};
  const current = ["ask", "accept-edits", "bypass"].includes(state.status?.permissionMode)
    ? state.status.permissionMode
    : (["ask", "accept-edits", "bypass"].includes(cfg.permissionMode) ? cfg.permissionMode : "ask");
  if (!["ask", "accept-edits", "bypass"].includes(st.permDraft)) st.permDraft = current;

  body.append(h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title", text: "当前生效模式" }),
    h("div", { class: "settings-note" },
      h("div", { text: `当前：${current}` }),
      h("div", { class: "settings-hint", text: "保存会写入当前工作区的 .orbloop/config.yaml（permissions.defaultMode），并重启引擎（保留当前会话）。不写用户级 ~/.orbloop。" }),
      data.permissionEnvOverride
        ? h("div", { class: "settings-notice bad", text: "检测到外部环境变量 ORBLOOP_PERMISSION_MODE：保存后会以你选择的模式覆盖它（仅本次桌面会话及其重启；下次重新启动桌面时该环境变量仍优先）。" })
        : null,
    ),
  ));

  const options = h("div", { class: "perm-options" });
  for (const opt of PERMISSION_MODE_OPTIONS) {
    const radio = h("input", { type: "radio", name: "perm-mode", value: opt.id });
    radio.checked = st.permDraft === opt.id;
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      st.permDraft = opt.id;
      st.permConfirm = null;
      st.notice = null;
      renderSettings();
    });
    options.append(h("label", { class: `perm-option${st.permDraft === opt.id ? " active" : ""}${opt.id === "bypass" ? " danger" : ""}` },
      radio,
      h("div", { class: "perm-option-body" },
        h("div", { class: "perm-option-title" }, h("span", { text: opt.title }), opt.id === current ? h("span", { class: "key-badge ok", text: "当前生效" }) : null),
        h("div", { class: "settings-hint", text: opt.desc }),
      ),
    ));
  }
  body.append(h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title", text: "权限模式" }),
    options,
    h("div", { class: "settings-actions" },
      h("button", { class: "primary", text: st.saving ? "保存并重启引擎中…" : "保存权限模式（重启引擎，保留当前会话）", disabled: st.saving, onclick: askSavePermissionMode }),
      h("span", { class: "spacer" }),
      h("span", { class: "settings-hint", text: paths.configPath ? `写入：${paths.configPath}` : "" }),
    ),
  ));

  if (st.permConfirm && st.permConfirm.mode === "bypass") {
    const cancelBtn = h("button", { class: "primary", text: "取消（默认）", disabled: st.saving, onclick: () => { st.permConfirm = null; renderSettings(); } });
    const okBtn = h("button", { class: "danger-ghost", text: st.saving ? "保存中…" : "确认启用 bypass", disabled: st.saving, onclick: savePermissionMode });
    body.append(h("div", { class: "settings-section bypass-confirm" },
      h("div", { class: "settings-notice bad", text: "⚠ 确认启用 bypass？bypass 会自动放行所有危险工具询问（包括 bash 等），等于把本机交给模型；系统路径保护等硬性保护仍在，但不是沙箱。保存后写入当前工作区 config.yaml，下次打开仍是 bypass（若桌面被外部 ORBLOOP_PERMISSION_MODE 覆盖则以该环境变量为准）。" }),
      h("div", { class: "settings-actions" }, cancelBtn, okBtn),
    ));
  }
}

function askSavePermissionMode() {
  const st = state.settings;
  if (st.saving) return;
  if (!["ask", "accept-edits", "bypass"].includes(st.permDraft)) { toast("权限模式不合法"); return; }
  if (st.permDraft === "bypass") {
    st.permConfirm = { mode: "bypass" };
    st.notice = null;
    renderSettings();
    return;
  }
  void savePermissionMode();
}

async function savePermissionMode() {
  const st = state.settings;
  if (st.saving) return;
  const mode = st.permDraft;
  if (!["ask", "accept-edits", "bypass"].includes(mode)) { toast("权限模式不合法"); return; }
  if (mode === "bypass" && (!st.permConfirm || st.permConfirm.mode !== "bypass")) return;
  st.saving = true; st.notice = null; st.permConfirm = null;
  renderSettings();
  try {
    const r = await api("/api/permission-mode", { mode });
    st.data = {
      ...(st.data || {}),
      config: r.config, keyStatus: r.keyStatus, paths: r.paths,
      permissionEnvOverride: r.permissionEnvOverride != null ? !!r.permissionEnvOverride : !!r.envOverride,
    };
    st.draft = settingsClone(r.config);
    st.permDraft = r.mode;
    state.permissionEnvOverride = r.envOverride != null ? !!r.envOverride : !!state.permissionEnvOverride;
    if (r.snapshot) applySnapshot(r.snapshot, { replaceChat: true });
    clearBanner();
    st.notice = {
      kind: "ok",
      text: `权限模式已切换为 ${r.mode} 并重启引擎（当前会话已保留）。${r.envOverride ? "\n检测到外部环境变量 ORBLOOP_PERMISSION_MODE：本次桌面会话已覆盖为所选模式（下次启动桌面时该环境变量仍优先）。" : ""}`,
    };
  } catch (e) {
    st.notice = { kind: "bad", text: `保存权限模式失败：${e.message}` };
  }
  st.saving = false;
  renderSettings();
}

function permissionScopeLabel(scope) {
  if (scope === "one-shot") return "一次性";
  if (scope === "session") return "本会话";
  if (scope === "persistent") return "持久";
  return String(scope || "未知");
}

function renderSettingsAuthTab(body) {
  const st = state.settings;
  body.append(h("div", { class: "settings-section" },
    h("div", { class: "settings-section-title" },
      h("span", { text: "本会话授权" }),
      h("span", { class: "spacer" }),
      h("button", { class: "ghost mini", text: st.tokensLoading ? "刷新中…" : "刷新", disabled: st.tokensLoading || !!st.revokingId, onclick: () => loadPermissionTokens() }),
    ),
    h("div", { class: "settings-hint", text: "列出引擎当前活跃的授权（一次性 / 本会话 / 其它所有工具）。撤销后对应工具下一次调用会重新询问；不显示签名或原始 token。" }),
  ));
  if (st.tokensError) body.append(h("div", { class: "settings-notice bad", text: st.tokensError }));
  if (st.tokensLoading && !st.tokens.length) {
    body.append(h("div", { class: "settings-note", text: "正在读取授权列表…" }));
    return;
  }
  if (!st.tokens.length) {
    body.append(h("div", { class: "settings-note", text: "本会话暂无授权" }));
    return;
  }
  const list = h("div", { class: "settings-section perm-list" });
  const sorted = [...st.tokens].sort((a, b) => (b.issuedAt || 0) - (a.issuedAt || 0));
  for (const tok of sorted) {
    const exp = Number(tok.expiresAt) || 0;
    const expired = exp <= Date.now();
    const revoking = st.revokingId === tok.tokenId;
    list.append(h("div", { class: "perm-row" },
      h("div", { class: "perm-main" },
        h("div", { class: "perm-tool" },
          h("span", { class: "perm-tool-name", text: tok.tool || "(未知工具)" }),
          h("span", { class: "key-badge", text: permissionScopeLabel(tok.scope) }),
        ),
        h("div", { class: "settings-hint", text: tok.reason || "(无说明)" }),
        h("div", { class: "perm-meta" },
          h("span", { text: `签发：${fmtTime(new Date(tok.issuedAt || 0).toISOString())}` }),
          h("span", { text: " · 剩余：" }),
          h("span", { class: "perm-remaining", "data-expires": String(exp), text: fmtCountdown(exp - Date.now()) }),
        ),
      ),
      h("button", {
        class: "danger-ghost", text: revoking ? "撤销中…" : "撤销",
        disabled: !!st.revokingId || expired,
        title: expired ? "已过期" : "撤销此授权；后续同工具调用会重新询问",
        onclick: () => revokePermissionToken(tok),
      }),
    ));
  }
  body.append(list);
}

function startPermissionCountdownTick() {
  const root = $("settings-root");
  const update = () => {
    for (const el of root.querySelectorAll("[data-expires]")) {
      const exp = Number(el.getAttribute("data-expires")) || 0;
      el.textContent = fmtCountdown(exp - Date.now());
    }
  };
  update();
  state.settings.permTimer = setInterval(update, 500);
}

async function loadPermissionTokens() {
  const st = state.settings;
  if (st.tokensLoading) return;
  st.tokensLoading = true; st.tokensError = "";
  if (st.open && st.tab === "auth") renderSettings();
  try {
    const r = await api("/api/permissions");
    st.tokens = Array.isArray(r.tokens) ? r.tokens : [];
  } catch (e) {
    st.tokensError = `读取本会话授权失败：${e.message}`;
  }
  st.tokensLoading = false;
  if (st.open && st.tab === "auth") renderSettings();
}

async function revokePermissionToken(tok) {
  const st = state.settings;
  if (st.revokingId) return;
  st.revokingId = tok.tokenId; st.notice = null;
  renderSettings();
  try {
    const r = await api("/api/permissions/revoke", { id: tok.tokenId });
    if (Array.isArray(r.tokens)) st.tokens = r.tokens;
    if (r.snapshot) applySnapshot(r.snapshot, { replaceChat: true });
    st.notice = r.restartDeferred
      ? { kind: "ok", text: `已撤销 ${tok.tool || "授权"}；当前任务仍在运行，任务结束后会自动重启引擎，使撤销完全生效。` }
      : { kind: "ok", text: `已撤销 ${tok.tool || "授权"}，引擎已重启；该工具下次调用会重新询问。` };
  } catch (e) {
    st.notice = { kind: "bad", text: `撤销授权失败：${e.message}` };
  }
  st.revokingId = "";
  renderSettings();
}

function askConfirmKey() {
  const st = state.settings;
  const key = String(st.keyValue || "").trim();
  if (!st.keyEnv || !ENV_NAME_RE.test(st.keyEnv)) { toast("环境变量名不合法"); return; }
  if (!key) { toast("请输入 API Key"); return; }
  if (/[\r\n\0]/.test(st.keyValue)) { toast("Key 不能包含换行或控制字符"); return; }
  if (key.length > 4096) { toast("Key 太长"); return; }
  st.keyValue = key;
  st.keyConfirm = { envVar: st.keyEnv, value: key };
  renderSettings();
}

function applySettingsResponse(r) {
  const st = state.settings;
  if (typeof r.permissionEnvOverride === "boolean") {
    state.permissionEnvOverride = r.permissionEnvOverride;
    renderStatus();
  }
  st.data = {
    config: r.config, keyStatus: r.keyStatus, paths: r.paths,
    permissionEnvOverride: r.permissionEnvOverride != null ? !!r.permissionEnvOverride : !!(st.data && st.data.permissionEnvOverride),
  };
  st.draft = settingsClone(r.config);
  if (r.snapshot) applySnapshot(r.snapshot, { replaceChat: true });
  clearBanner();
}

async function saveSettingsModels() {
  const st = state.settings;
  if (st.saving) return;
  const draft = st.draft;
  const providers = (draft.providers || []).map((p) => ({
    name: String(p.name || "").trim(),
    type: p.type || "openai",
    baseUrl: String(p.baseUrl || "").trim(),
    apiKeyEnv: String(p.apiKeyEnv || "").trim(),
    models: Array.isArray(p.models) ? p.models : [],
  }));
  const names = new Set();
  for (const p of providers) {
    if (!p.name) { toast("供应商名称不能为空"); return; }
    if (names.has(p.name)) { toast(`供应商名称重复：${p.name}`); return; }
    names.add(p.name);
    if (p.apiKeyEnv && !ENV_NAME_RE.test(p.apiKeyEnv)) { toast(`「${p.name}」的密钥环境变量名不合法`); return; }
  }
  // Send only the fields the UI edits (provider/model); untouched temperature /
  // maxTokens / contextWindow stay as they are in the existing config file.
  const modelOverrides = {};
  for (const [id, o] of Object.entries(draft.modelOverrides || {})) {
    if (!o || typeof o !== "object") continue;
    const provider = String(o.provider || "").trim();
    const model = String(o.model || "").trim();
    if (!provider || !model) continue;
    modelOverrides[id] = { provider, model };
  }
  st.saving = true; st.notice = null; renderSettings();
  try {
    const r = await api("/api/config", { config: { providers, modelOverrides } });
    applySettingsResponse(r);
    st.notice = { kind: "ok", text: `已保存并应用：配置写入 ${r.paths.configPath}；引擎已重启，当前会话已保留。\n如果某个供应商还没有设置 Key，请到「API Key」页填写。` };
  } catch (e) {
    st.notice = { kind: "bad", text: `保存失败：${e.message}` };
  }
  st.saving = false;
  renderSettings();
}

async function confirmSaveKey() {
  const st = state.settings;
  if (st.saving || !st.keyConfirm) return;
  const { envVar, value } = st.keyConfirm;
  st.saving = true; st.notice = null; renderSettings();
  try {
    const r = await api("/api/config", { envVars: { [envVar]: value } });
    st.keyValue = "";
    st.keyConfirm = null;
    applySettingsResponse(r);
    st.notice = { kind: "ok", text: `已写入 ${envVar} 到当前工作区 .env，并重启引擎（当前会话已保留）。` };
    toast("API Key 已保存并生效");
  } catch (e) {
    st.keyValue = "";
    st.keyConfirm = null;
    st.notice = { kind: "bad", text: `写入 Key 失败：${e.message}` };
  }
  st.saving = false;
  renderSettings();
}

async function openSettings() {
  const st = state.settings;
  clearInterval(st.permTimer); st.permTimer = null;
  st.open = true; st.loading = true; st.error = ""; st.notice = null; st.keyConfirm = null; st.keyValue = "";
  st.permConfirm = null; st.tokens = []; st.tokensError = ""; st.revokingId = "";
  renderSettings();
  try {
    const r = await api("/api/config");
    st.data = r;
    st.draft = settingsClone(r.config);
    const first = (st.draft.providers || []).find((p) => p.apiKeyEnv);
    st.keyEnv = first ? first.apiKeyEnv : "";
    if (typeof r.permissionEnvOverride === "boolean") state.permissionEnvOverride = r.permissionEnvOverride;
    const cur = state.status?.permissionMode || (r.config && r.config.permissionMode) || "ask";
    st.permDraft = ["ask", "accept-edits", "bypass"].includes(cur) ? cur : "ask";
  } catch (e) {
    st.error = `读取设置失败：${e.message}`;
  }
  st.loading = false;
  renderStatus();
  renderSettings();
  if (st.open && st.tab === "auth") void loadPermissionTokens();
}

function closeSettings() {
  if (state.settings.saving) { toast("正在保存，请稍候…"); return; }
  clearInterval(state.settings.permTimer);
  state.settings.permTimer = null;
  state.settings.open = false;
  renderSettings();
}

// ---- actions ----------------------------------------------------------------
async function sendMessage() {
  const input = $("input");
  const text = input.value.trim();
  if (!text || state.busy || state.switching) return;
  const key = nextKey();
  const id = `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  state.chat.push({ kind: "user", key, text });
  state.busy = true; state.queryId = id; state.queryStartedAt = Date.now();
  state.liveAssistant = null;
  input.value = "";
  clearBanner();
  renderChat(); updateComposer(); renderStatus(); renderSidebar(); scrollChatIfNearBottom(true);
  try {
    const r = await api("/api/query", { text, id });
    if (r.id) state.queryId = r.id;
  } catch (e) {
    state.busy = false; state.queryId = null;
    // A rejected send (e.g. a workspace switch started first) must not silently
    // lose the prompt: drop the optimistic bubble and put the text back.
    const idx = state.chat.findIndex((m) => m.kind === "user" && m.key === key);
    if (idx >= 0) state.chat.splice(idx, 1);
    if (!input.value.trim()) input.value = text;
    renderChat();
    showBanner(`发送失败：${e.message}`);
    updateComposer(); renderStatus(); renderSidebar();
  }
}

async function cancelRun() {
  try { await api("/api/cancel", {}); toast("已请求停止…"); }
  catch (e) { toast(`取消失败：${e.message}`); }
}

async function refreshSessions() {
  try {
    const r = await api("/api/sessions");
    state.sessions = r.sessions || [];
    renderSidebar();
  } catch (e) { toast(`刷新会话失败：${e.message}`); }
}

async function boot() {
  setupNotificationButton();
  setupWorkspaceSwitch();
  $("input").addEventListener("input", updateComposer);
  $("input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
  });
  $("send-btn").onclick = sendMessage;
  $("cancel-btn").onclick = cancelRun;
  $("new-session").onclick = newSession;
  $("fork-session").onclick = forkSession;
  $("refresh-sessions").onclick = refreshSessions;
  $("refresh-files").onclick = refreshFilesNow;
  $("open-settings").onclick = openSettings;
  document.querySelectorAll(".tab").forEach((b) => { b.onclick = () => switchInspectorTab(b.dataset.view); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const req = activePermission();
    if (req) {
      e.preventDefault();
      api("/api/permission", { id: req.id, allow: false }).then(() => {
        state.pendingPermissions = state.pendingPermissions.filter((p) => p.id !== req.id);
        renderModal();
      }).catch((err) => toast(err.message));
      return;
    }
    const ask = activeAsk();
    if (ask) {
      e.preventDefault();
      api("/api/ask", { id: ask.id, cancelled: true }).then(() => {
        state.pendingAsks = state.pendingAsks.filter((a) => a.id !== ask.id);
        renderModal();
      }).catch((err) => toast(err.message));
      return;
    }
    if (state.pendingDelete) {
      e.preventDefault();
      state.pendingDelete = null;
      renderModal();
      return;
    }
    if (state.settings.open) {
      e.preventDefault();
      if (state.settings.permConfirm) { state.settings.permConfirm = null; renderSettings(); return; }
      if (state.settings.keyConfirm) { state.settings.keyConfirm = null; renderSettings(); return; }
      closeSettings();
    }
  });
  renderChat(); renderStatus(); renderFiles(); renderViewer(); updateComposer();
  try {
    const snap = await api("/api/snapshot");
    applySnapshot(snap, { replaceChat: true });
    connectEvents();
  } catch (e) {
    setConn("连接失败", "bad");
    showBanner(`无法连接本地桌面服务：${e.message}`);
  }
}

boot();
