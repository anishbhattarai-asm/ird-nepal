// Runs in the sandboxed renderer before the page. Exposes one function, nothing else from Node or
// Electron: the page calls window.posBridge.request(method, path, body) and gets { status, body }.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('posBridge', {
  request: (method, path, body) => ipcRenderer.invoke('pos:request', { method, path, body }),
});
