const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("desktopShell", {
  electron: true,
  platform: process.platform,
});
