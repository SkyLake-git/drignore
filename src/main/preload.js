const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("drignore", {
  getStatus: () => ipcRenderer.invoke("get-status"),
  triggerSync: () => ipcRenderer.invoke("trigger-sync"),
  togglePause: () => ipcRenderer.invoke("toggle-pause"),
  saveRules: (rules) => ipcRenderer.invoke("save-rules", rules),
  testRules: (payload) => ipcRenderer.invoke("test-rules", payload),
  saveConfig: (cfg) => ipcRenderer.invoke("save-config", cfg),
  login: (credPath) => ipcRenderer.invoke("auth-login", credPath),
  logout: () => ipcRenderer.invoke("auth-logout"),
  listDriveFolders: () => ipcRenderer.invoke("list-drive-folders"),
  pickFolder: () => ipcRenderer.invoke("pick-folder"),
  pickCredentials: () => ipcRenderer.invoke("pick-credentials"),
  openDriveWeb: () => ipcRenderer.invoke("open-drive-web"),
  clearEvents: (target) => ipcRenderer.invoke("clear-events", target),
  resetRemoteCache: () => ipcRenderer.invoke("reset-remote-cache"),
  checkUpdate: () => ipcRenderer.invoke("check-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  quitApp: () => ipcRenderer.invoke("quit-app"),
  onStateChanged: (cb) => ipcRenderer.on("state-changed", () => cb()),
});
