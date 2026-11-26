'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function on(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('deck', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  addSession: () => ipcRenderer.invoke('session:add'),
  addSessionPath: (cwd) => ipcRenderer.invoke('session:addPath', cwd),
  removeSession: (sessionId) => ipcRenderer.invoke('session:remove', sessionId),
  setActive: (sessionId) => ipcRenderer.invoke('session:setActive', sessionId),

  addPane: (args) => ipcRenderer.invoke('pane:add', args),
  removePane: (args) => ipcRenderer.invoke('pane:remove', args),
  saveAgents: (list) => ipcRenderer.invoke('agents:save', list),

  startPty: (args) => ipcRenderer.invoke('pty:start', args),
  writePty: (args) => ipcRenderer.send('pty:write', args),
  resizePty: (args) => ipcRenderer.send('pty:resize', args),
  onPtyData: (handler) => on('pty:data', handler),
  onPtyExit: (handler) => on('pty:exit', handler),

  historyKinds: () => ipcRenderer.invoke('history:kinds'),
  historyList: (cwd) => ipcRenderer.invoke('history:list', cwd),

  gitOverview: (cwd) => ipcRenderer.invoke('git:overview', cwd),
  gitDiff: (args) => ipcRenderer.invoke('git:diff', args),

  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard:write', text),
  openFolder: (cwd) => ipcRenderer.invoke('shell:openFolder', cwd),
  isWindowFocused: () => ipcRenderer.invoke('window:isFocused'),
});
