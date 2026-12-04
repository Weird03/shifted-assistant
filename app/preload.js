const { contextBridge, ipcRenderer, webUtils } = require("electron");

const CHANNELS = ["activity", "activity-update", "approval", "approval-done", "history", "unreal-status",
  "task-update", "task-removed", "term-data", "restored", "update", "toast"];

// Platform class before first paint, so the Windows title bar layout never flashes in wrong.
window.addEventListener("DOMContentLoaded", () => document.body.classList.add("platform-" + process.platform));

contextBridge.exposeInMainWorld("sa", {
  state: () => ipcRenderer.invoke("state"),
  decide: (id, approve, note) => ipcRenderer.invoke("decide", { id, approve, note }),
  openUnreal: () => ipcRenderer.invoke("open-unreal"),
  pickProject: () => ipcRenderer.invoke("pick-project"),
  installPlugin: () => ipcRenderer.invoke("install-plugin"),
  discard: (assets) => ipcRenderer.invoke("discard", assets),
  clearMarks: (assets) => ipcRenderer.invoke("clear-marks", assets),
  changelistText: () => ipcRenderer.invoke("changelist-text"),
  openPath: (p) => ipcRenderer.invoke("open-path", p),
  openExternal: (url) => ipcRenderer.invoke("open-external", url),
  saveImage: (base64, ext) => ipcRenderer.invoke("save-image", { base64, ext }),
  readImage: (file) => ipcRenderer.invoke("read-image", file),
  snip: () => ipcRenderer.invoke("snip"),
  pathForFile: (f) => { try { return webUtils.getPathForFile(f); } catch { return ""; } },
  pastSessions: () => ipcRenderer.invoke("past-sessions"),
  importSession: (sessionId, title) => ipcRenderer.invoke("task-import", { sessionId, title }),
  restoreNow: (cols, rows) => ipcRenderer.invoke("restore-now", { cols, rows }),
  setAutoRestore: (on) => ipcRenderer.invoke("set-auto-restore", on),
  checkUpdate: () => ipcRenderer.invoke("update-check"),
  downloadUpdate: () => ipcRenderer.invoke("update-download"),
  installUpdate: () => ipcRenderer.invoke("update-install"),

  createTask: (title, prompt) => ipcRenderer.invoke("task-create", { title, prompt }),
  updateTask: (id, patch) => ipcRenderer.invoke("task-update", { id, patch }),
  removeTask: (id) => ipcRenderer.invoke("task-remove", id),
  startTask: (id, cols, rows) => ipcRenderer.invoke("task-start", { id, cols, rows }),
  stopTask: (id) => ipcRenderer.invoke("task-stop", id),
  termBuffer: (id) => ipcRenderer.invoke("term-buffer", id),
  termInput: (id, data) => ipcRenderer.send("term-input", { id, data }),
  termResize: (id, cols, rows) => ipcRenderer.send("term-resize", { id, cols, rows }),

  on: (channel, fn) => {
    if (CHANNELS.includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data));
  },
});
