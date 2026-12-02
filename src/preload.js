'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = ['scan:progress', 'scan:snapshot', 'scan:done', 'scan:error', 'history:updated'];

contextBridge.exposeInMainWorld('cdesktop', {
  info: () => ipcRenderer.invoke('app:info'),

  startScan: (mode) => ipcRenderer.invoke('scan:start', { mode }),
  stopScan: () => ipcRenderer.invoke('scan:stop'),
  fetchChildren: (targetPath) => ipcRenderer.invoke('scan:children', { path: targetPath }),

  reveal: (targetPath) => ipcRenderer.invoke('shell:reveal', { path: targetPath }),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  openDataDir: () => ipcRenderer.invoke('shell:openDataDir'),

  history: {
    list: () => ipcRenderer.invoke('history:list'),
    get: (id) => ipcRenderer.invoke('history:get', id),
    clear: () => ipcRenderer.invoke('history:clear'),
  },

  on: (event, handler) => {
    if (!EVENTS.includes(event)) throw new Error(`unsupported event: ${event}`);
    const listener = (_e, payload) => handler(payload);
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },
});
