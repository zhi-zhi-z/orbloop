// Minimal Electron shell for the OrbLoop Desktop MVP. It starts the same
// local-only server used by `npm run desktop` and loads it in a sandboxed
// BrowserWindow. Closing the window hides to tray so a background run can
// finish and notify; tray menu -> Quit actually stops the engine child.
const { app, BrowserWindow, Notification, Tray, Menu, nativeImage, dialog, ipcMain } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let win = null;
let tray = null;
let desktop = null;
let isQuitting = false;
let stopping = false;

function workspaceArg() {
  const args = process.argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--workspace") return args[i + 1] ?? "";
    if (String(args[i]).startsWith("--workspace=")) return String(args[i]).slice("--workspace=".length);
  }
  return process.env.ORBLOOP_DESKTOP_WORKSPACE || process.cwd();
}

function focusWindow() {
  if (!win) return;
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } catch { /* window may be closing */ }
}

function notify(title, body) {
  try {
    if (typeof Notification.isSupported === "function" && !Notification.isSupported()) return;
    if (win && win.isFocused() && !win.isMinimized()) return;
    const n = new Notification({ title: String(title), body: String(body || "").replace(/\s+/g, " ").slice(0, 240) });
    n.on("click", focusWindow);
    n.show();
  } catch { /* OS notification is best-effort */ }
}

function attachNotifications(bridge) {
  bridge.on("event", (ev) => {
    if (!ev || typeof ev !== "object") return;
    const focused = !!win && win.isFocused() && !win.isMinimized();
    if (ev.type === "done" && !focused) {
      notify("OrbLoop — 已完成", ev.text || "本轮运行结束");
    } else if (ev.type === "error" && !focused) {
      notify("OrbLoop — 出错", ev.message || "engine error");
    } else if (ev.type === "permission_request" && !focused) {
      const s = ev.summary || {};
      notify("OrbLoop — 需要权限", `${s.title || ev.tool || "permission"}${s.target ? `：${s.target}` : ""}`);
    } else if (ev.type === "ask_request" && !focused) {
      notify("OrbLoop — 需要你的回答", ev.questions?.[0]?.question || "Agent 在等待你的输入");
    } else if (ev.type === "notify") {
      notify("OrbLoop", ev.message || "通知");
    }
  });
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, "assets", "icon.png"));
    tray = new Tray(icon);
    tray.setToolTip("OrbLoop — Desktop");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "显示 OrbLoop", click: focusWindow },
      { type: "separator" },
      { label: "退出", click: () => { isQuitting = true; app.quit(); } },
    ]));
    tray.on("click", focusWindow);
  } catch { /* tray is optional; window + notifications still work */ }
}

/**
 * Workspace switch: the only way a new workspace can enter the engine.
 *
 * The renderer sends NO path — it can only ask for this dialog. The picked
 * directory goes straight to the bridge, which restarts the engine child with
 * cwd = that directory in a NEW session. The rejection rules (filesystem root,
 * home dir, system dirs) live in the engine's paths.ts and are evaluated by the
 * live engine, not re-implemented here. Nothing is written to config.
 */
function registerWorkspaceIpc() {
  ipcMain.handle("orbloop:pick-workspace", async () => {
    if (!desktop) return { ok: false, error: "desktop server is not ready" };
    if (desktop.bridge.busy) return { ok: false, error: "A query is running. Cancel it before switching workspaces." };
    if (desktop.bridge.switching) return { ok: false, error: "Workspace switching is in progress." };
    const options = { title: "选择工作区", properties: ["openDirectory"], defaultPath: desktop.bridge.workspace };
    let picked;
    try {
      picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    } catch (err) {
      return { ok: false, error: `directory dialog failed: ${err?.message ?? err}` };
    }
    if (!picked || picked.canceled || !picked.filePaths || !picked.filePaths.length) return { canceled: true };
    try {
      const snapshot = await desktop.bridge.switchWorkspace(picked.filePaths[0]);
      return { ok: true, workspace: desktop.bridge.workspace, snapshot };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  });
}

async function createWindow() {
  const { createDesktopServer } = await import(pathToFileURL(path.join(__dirname, "server.mjs")).href);
  desktop = await createDesktopServer({ workspace: workspaceArg(), port: 0 });
  attachNotifications(desktop.bridge);

  win = new BrowserWindow({
    width: 1460,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    title: "OrbLoop — Desktop",
    backgroundColor: "#0f1115",
    icon: path.join(__dirname, "assets", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
    },
  });
  const allowedOrigin = new URL(desktop.url).origin;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    try { if (new URL(url).origin !== allowedOrigin) event.preventDefault(); }
    catch { event.preventDefault(); }
  });
  win.on("close", (event) => {
    if (!isQuitting) {
      // Keep the app/tray alive so a background query can finish and notify.
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => { win = null; });
  await win.loadURL(desktop.url);
  createTray();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => focusWindow());
  app.whenReady().then(async () => {
    try { app.setAppUserModelId("com.orbloop.desktop"); } catch { /* not Windows */ }
    registerWorkspaceIpc();
    try { await createWindow(); }
    catch (err) {
      // Show a readable reason (engine startup failures keep the window open
      // and are rendered in-page; this is for hard startup errors only).
      const message = String(err?.engineError?.message || err?.message || err || "unknown error");
      const tail = String(err?.engineError?.stderrTail || "");
      try { dialog.showErrorBox("OrbLoop desktop failed to start", tail ? `${message}\n\n${tail}` : message); } catch { /* no GUI */ }
      app.exit(1);
    }
  });
  app.on("window-all-closed", () => { /* tray/mac keep alive; use tray Quit */ });
  app.on("activate", () => { focusWindow(); });
  app.on("before-quit", (event) => {
    if (stopping) return;
    event.preventDefault();
    isQuitting = true;
    stopping = true;
    Promise.resolve(desktop?.close?.()).catch(() => {}).finally(() => { app.quit(); });
  });
}
