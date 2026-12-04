// The only bridge between the page and the desktop shell. The page stays an
// ordinary web page (no Node), and gets exactly these calls.

const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, callback) {
  const listener = (_event, ...args) => callback(...args);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("desktop", {
  platform: process.platform,
  info: () => ipcRenderer.invoke("app:info"),
  quit: () => ipcRenderer.invoke("app:quit"),
  openPath: (target) => ipcRenderer.invoke("shell:open-path", target),
  showItem: (target) => ipcRenderer.invoke("shell:show-item", target),
  setAttention: (count) => ipcRenderer.send("app:attention", count),
  term: {
    create: (options) => ipcRenderer.invoke("term:create", options),
    write: (id, data) => ipcRenderer.send("term:write", id, data),
    resize: (id, cols, rows) => ipcRenderer.send("term:resize", id, cols, rows),
    kill: (id) => ipcRenderer.send("term:kill", id),
    onData: (callback) => subscribe("term:data", callback),
    onExit: (callback) => subscribe("term:exit", callback),
  },
});
