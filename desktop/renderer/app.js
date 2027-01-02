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
  pendingDelete: null,
  pendingWorkspaceSwitch: null,
  recentWorkspaces: [],
  recentMenuOpen: false,
  activeFile: null,
  activeView: "files",
  viewer: null,
  connected: false,
  filesTimer: null,
  countdownTimer: null,
  toastTimer: null,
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

function noWorkspaceSelected() {
  return isElectron && !workspaceRoot();
}

function updateComposer() {
  const noWs = noWorkspaceSelected();
  const locked = !!state.busy || !!state.switching || noWs;
  $("input").disabled = noWs;
  $("send-btn").disabled = locked || !$("input").value.trim();
  $("cancel-btn").hidden = !state.busy;
  $("composer-hint").textContent = noWs ? "请先选定工作区" : state.switching ? "正在切换工作区…" : state.busy ? "运行中… 可在右侧查看文件改动，权限请求会弹窗" : "Enter 发送 · Shift+Enter 换行";
}

// ---- sessions / status / files ---------------------------------------------
function workspaceFolderName(root) {
  const s = String(root || "").replace(/[\\/]+$/, "");
  return s ? baseName(s) : "";
}
function renderWorkspace() {
  const root = workspaceRoot();
  const name = workspaceFolderName(root);
  const fallback = $("workspace");
  fallback.textContent = root;
  fallback.title = root;
  const picker = $("switch-workspace");
  const nameEl = $("workspace-name");
  const actionEl = $("workspace-action");
  if (nameEl) nameEl.textContent = name || "未选择";
  if (actionEl) actionEl.textContent = root ? "打开文件夹" : "选定工作区";
  if (picker && !picker.hidden) {
    picker.disabled = !!(state.busy || state.switching);
    const blockedHint = state.switching ? "正在切换工作区…" : state.busy ? "运行中，先停止再切换工作区" : "";
    picker.title = blockedHint || (root ? `${root}\n点击「打开文件夹」选定工作区（会新建会话）` : "选定工作区");
    picker.setAttribute("aria-label", root ? `当前工作区 ${name}，点击打开文件夹` : "选定工作区");
  }
  // No valid workspace (no-workspace startup): show the welcome chooser instead
  // of the chat/composer; session controls are disabled in renderSidebar.
  const noWs = noWorkspaceSelected();
  const welcome = $("welcome");
  if (welcome) welcome.hidden = !noWs;
  const chat = $("chat");
  if (chat) chat.hidden = noWs;
  const composer = $("composer");
  if (composer) composer.hidden = noWs;
  renderRecentWorkspaces();
}

function renderRecentWorkspaces() {
  const items = isElectron && Array.isArray(state.recentWorkspaces) ? state.recentWorkspaces : [];
  const cur = workspaceRoot();
  const menu = $("recent-menu");
  if (menu) {
    menu.replaceChildren();
    const open = state.recentMenuOpen && items.length > 0 && !state.switching;
    menu.hidden = !open;
    if (open) {
      for (let i = 0; i < items.length; i++) {
        const p = items[i];
        menu.append(h("button", {
          class: "recent-item", type: "button", title: p, disabled: state.busy || state.switching,
          onclick: () => { state.recentMenuOpen = false; renderRecentWorkspaces(); requestWorkspaceSwitch("recent", i); },
        },
          h("span", { class: "ri-name", text: workspaceFolderName(p) || p }),
        ));
      }
    }
  }
  const toggle = $("recent-workspaces");
  if (toggle) {
    toggle.hidden = !isElectron || items.length === 0;
    toggle.disabled = !!(state.busy || state.switching);
    toggle.textContent = state.recentMenuOpen ? "▴" : "▾";
    toggle.setAttribute("aria-expanded", state.recentMenuOpen ? "true" : "false");
    toggle.title = items.length ? `最近工作区（${items.length}）` : "最近工作区";
  }
  const wrap = $("welcome-recent-wrap");
  const box = $("welcome-recent");
  if (wrap && box) {
    box.replaceChildren();
    wrap.hidden = !(isElectron && items.length > 0);
    for (let i = 0; i < items.length; i++) {
      const p = items[i];
      box.append(h("button", {
        class: "welcome-recent-item", type: "button", title: p, disabled: state.busy || state.switching,
        onclick: () => requestWorkspaceSwitch("recent", i),
      },
        h("span", { class: "wr-name", text: workspaceFolderName(p) || p }),
      ));
    }
  }
  // Avoid stale menu state when the current workspace changes.
  if (cur && state.recentMenuOpen && items.some((p) => sameWorkspaceLoose(p, cur))) state.recentMenuOpen = false;
}

function renderSidebar() {
  renderWorkspace();
  const list = $("session-list");
  list.replaceChildren();
  const noWs = noWorkspaceSelected();
  const locked = !!(state.busy || state.switching || noWs);
  if (noWs) {
    list.append(h("div", { class: "note-row", text: "选定工作区后显示会话" }));
  } else if (!state.sessions.length) {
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
  const welcomePick = $("welcome-pick");
  if (welcomePick) welcomePick.disabled = !!(state.busy || state.switching);
  const active = state.sessions.find((s) => s.id === state.sessionId);
  const title = active?.title || active?.preview || (state.sessionId ? `会话 ${state.sessionId.slice(0, 12)}` : "新会话");
  $("session-title").textContent = shorten(title, 60);
  $("session-title").title = title;
  $("session-sub").textContent = state.sessionId ? state.sessionId.slice(0, 22) : "尚未开始";
}
function statusChip(text, cls = "") { return h("span", { class: `chip ${cls}`, text }); }

function renderStatus() {
  const wrap = $("status-chips");
  wrap.replaceChildren();
  const status = state.status || {};
  const provider = status.model?.provider || "";
  const model = status.model?.name || status.model?.model || "";
  if (noWorkspaceSelected()) wrap.append(statusChip("未选择工作区", "warn"));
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
  state.pendingDelete = null;
  state.pendingWorkspaceSwitch = null;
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
  if (state.pendingWorkspaceSwitch) return renderWorkspaceSwitchModal(state.pendingWorkspaceSwitch);
  return undefined;
}

function renderWorkspaceSwitchModal(ctx) {
  const root = $("modal-root");
  const cur = workspaceFolderName(workspaceRoot()) || "当前工作区";
  const isRecent = !!(ctx && ctx.kind === "recent");
  const recentPath = isRecent && Number.isInteger(ctx.index) ? state.recentWorkspaces[ctx.index] : "";
  const recentName = recentPath ? (workspaceFolderName(recentPath) || recentPath) : "";
  const cancel = h("button", { class: "btn-deny", text: "取消（Esc）", onclick: () => { state.pendingWorkspaceSwitch = null; renderModal(); } });
  const go = h("button", { class: "btn-allow", text: isRecent ? "切换到此工作区" : "选择文件夹", onclick: () => {
    const pending = state.pendingWorkspaceSwitch;
    state.pendingWorkspaceSwitch = null;
    renderModal();
    if (pending && pending.kind === "recent") void switchRecentWorkspace(pending.index);
    else void pickAndSwitchWorkspace();
  } });
  const dialog = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": "切换工作区" },
    h("div", { class: "modal-head" },
      h("div", {}, h("div", { class: "modal-title", text: "切换工作区？" }), h("div", { class: "modal-sub", text: isRecent ? `当前工作区：${cur} → ${recentName || "最近工作区"}` : `当前工作区：${cur}` })),
      h("span", { class: "risk-badge caution", text: "新会话" }),
    ),
    h("div", { class: "modal-body" },
      h("div", { class: "caution-box", text: "切换工作区会新建会话；旧会话仍保留在原来的工作区，不会丢失。" }),
      h("div", { class: "viewer-note", text: isRecent ? `将直接切换到最近工作区「${recentName}」；引擎会在该目录重启，新会话为空。想查看旧会话，切回原工作区即可。` : "接下来会打开系统的文件夹选择框；选定后引擎会在新目录重启，新会话为空。想查看旧会话，切回原工作区即可。" }),
    ),
    h("div", { class: "modal-foot" }, h("span", { class: "spacer" }), cancel, go),
  );
  root.append(h("div", { class: "modal-mask" }, dialog));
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
function hasSessionMessages() {
  return state.chat.length > 0 || state.history.length > 0;
}

function sameWorkspaceLoose(a, b) {
  const norm = (p) => String(p || "").trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  const platform = (window.desktopShell && window.desktopShell.platform) || "";
  return platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

async function loadDesktopState() {
  if (!isElectron || !window.desktopShell || typeof window.desktopShell.getDesktopState !== "function") return;
  try {
    const s = await window.desktopShell.getDesktopState();
    state.recentWorkspaces = Array.isArray(s && s.recentWorkspaces) ? s.recentWorkspaces : [];
  } catch { /* recent list is best-effort */ }
  renderRecentWorkspaces();
}

function requestWorkspaceSwitch(kind = "pick", index = null) {
  if (state.switching) { toast("正在切换工作区…"); return; }
  if (state.busy) { toast("运行中，先停止再切换工作区"); return; }
  if (hasSessionMessages()) { state.pendingWorkspaceSwitch = { kind, index }; renderModal(); return; }
  if (kind === "recent") void switchRecentWorkspace(index);
  else void pickAndSwitchWorkspace();
}

function setupWorkspaceSwitch() {
  const btn = $("switch-workspace");
  const pick = window.desktopShell && window.desktopShell.pickWorkspace;
  if (!isElectron || typeof pick !== "function") { btn.hidden = true; btn.onclick = null; return; }
  btn.hidden = false;
  const fallback = $("workspace");
  if (fallback) fallback.hidden = true;
  btn.onclick = () => requestWorkspaceSwitch("pick");
}

async function performWorkspaceSwitch(switcher) {
  const btn = $("switch-workspace");
  if (!isElectron || typeof switcher !== "function") return;
  if (state.switching) { toast("正在切换工作区…"); return; }
  if (state.busy) { toast("运行中，先停止再切换工作区"); return; }
  const before = workspaceRoot();
  state.switching = true;
  state.recentMenuOpen = false;
  if (btn) btn.disabled = true;
  updateComposer(); renderSidebar();
  try {
    const r = await switcher();
    if (!r || r.canceled) return;
    if (!r.ok) { toast(`切换失败：${r.error || "这个目录不能作为工作区"}`); return; }
    const after = String(r.workspace || r.snapshot?.status?.workspace?.root || "");
    if (sameWorkspaceLoose(before, after)) { toast("当前工作区未变化"); return; }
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
    if (Array.isArray(r.recentWorkspaces)) state.recentWorkspaces = r.recentWorkspaces;
    clearBanner();
    toast(`已切换到工作区：${workspaceFolderName(after || workspaceRoot()) || "新工作区"}`);
    void loadDesktopState();
  } catch (e) {
    toast(`切换失败：${e.message}`);
  } finally {
    state.switching = false;
    if (btn) btn.disabled = false;
    updateComposer(); renderSidebar();
  }
}

async function pickAndSwitchWorkspace() {
  const pick = window.desktopShell && window.desktopShell.pickWorkspace;
  if (!isElectron || typeof pick !== "function") return;
  await performWorkspaceSwitch(() => pick());
}

async function switchRecentWorkspace(index) {
  const sw = window.desktopShell && window.desktopShell.switchRecentWorkspace;
  if (!isElectron || typeof sw !== "function") return;
  if (!Number.isInteger(index) || index < 0) return;
  await performWorkspaceSwitch(() => sw(index));
}

// ---- actions ----------------------------------------------------------------
async function sendMessage() {
  const input = $("input");
  const text = input.value.trim();
  if (!text || state.busy || state.switching) return;
  if (noWorkspaceSelected()) return;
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
  const welcomePick = $("welcome-pick");
  if (welcomePick) welcomePick.onclick = () => requestWorkspaceSwitch("pick");
  const recentToggle = $("recent-workspaces");
  if (recentToggle) recentToggle.onclick = () => { state.recentMenuOpen = !state.recentMenuOpen; renderRecentWorkspaces(); };
  document.addEventListener("click", (e) => {
    if (!state.recentMenuOpen) return;
    const t = e.target;
    if (t && t.closest && (t.closest("#recent-menu") || t.closest("#recent-workspaces"))) return;
    state.recentMenuOpen = false;
    renderRecentWorkspaces();
  });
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
    if (state.pendingWorkspaceSwitch) {
      e.preventDefault();
      state.pendingWorkspaceSwitch = null;
      renderModal();
      return;
    }
    if (state.recentMenuOpen) {
      e.preventDefault();
      state.recentMenuOpen = false;
      renderRecentWorkspaces();
    }
  });
  renderChat(); renderStatus(); renderFiles(); renderViewer(); updateComposer();
  try {
    const snap = await api("/api/snapshot");
    applySnapshot(snap, { replaceChat: true });
    connectEvents();
    void loadDesktopState();
  } catch (e) {
    setConn("连接失败", "bad");
    showBanner(`无法连接本地桌面服务：${e.message}`);
  }
}

boot();
