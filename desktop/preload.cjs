const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktopShell", {
  electron: true,
  platform: process.platform,
  // Opens the native directory picker in the MAIN process and returns its
  // result. Deliberately takes no path argument: the renderer can never point
  // the engine at a directory it made up.
  pickWorkspace: () => ipcRenderer.invoke("orbloop:pick-workspace"),
});
