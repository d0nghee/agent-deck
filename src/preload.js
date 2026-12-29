'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function on(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('deck', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  appInfo: () => ipcRenderer.invoke('app:info'),
  checkAppUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
  installAppUpdate: () => ipcRenderer.invoke('app:installUpdate'),
  onAppUpdateProgress: (handler) => on('appUpdate:progress', handler),
  quit: () => ipcRenderer.invoke('app:quit'),

  pickFolder: (startPath) => ipcRenderer.invoke('folder:pick', startPath),
  folderExists: (dir) => ipcRenderer.invoke('folder:exists', dir),

  addPane: (args) => ipcRenderer.invoke('pane:add', args),
  movePane: (args) => ipcRenderer.invoke('pane:move', args),
  removePane: (paneId) => ipcRenderer.invoke('pane:remove', paneId),
  setPaneCwd: (args) => ipcRenderer.invoke('pane:setCwd', args),
  setPaneConversation: (args) => ipcRenderer.invoke('pane:setConversation', args),
  // window.confirm/alert 대신 쓴다. Windows에서 그 창을 닫으면 입력란에 글자가 들어가지 않는 문제가 있다.
  confirm: (message) => ipcRenderer.sendSync('dialog:confirm', String(message)),
  alert: (message) => {
    ipcRenderer.sendSync('dialog:alert', String(message));
  },
  setTitle: (args) => ipcRenderer.invoke('titles:set', args),
  togglePin: (pin) => ipcRenderer.invoke('pins:toggle', pin),
  desktopPins: (agentId) => ipcRenderer.invoke('pins:desktop', agentId),
  saveAgents: (list) => ipcRenderer.invoke('agents:save', list),
  listAccounts: (agentId) => ipcRenderer.invoke('accounts:list', agentId),
  switchAccount: (args) => ipcRenderer.invoke('accounts:switch', args),
  addAccount: (args) => ipcRenderer.invoke('accounts:add', args),
  removeAccount: (args) => ipcRenderer.invoke('accounts:remove', args),
  cancelAccountLogin: () => ipcRenderer.invoke('accounts:cancelLogin'),

  setPaneView: (args) => ipcRenderer.invoke('pane:setView', args),
  setPaneMode: (args) => ipcRenderer.invoke('pane:setMode', args),
  modeCatalog: () => ipcRenderer.invoke('modes:catalog'),
  setPaneModel: (args) => ipcRenderer.invoke('pane:setModel', args),
  modelCatalog: () => ipcRenderer.invoke('models:catalog'),
  setPaneTuning: (args) => ipcRenderer.invoke('pane:setTuning', args),
  tuningCatalog: () => ipcRenderer.invoke('tuning:catalog'),

  openChat: (args) => ipcRenderer.invoke('chat:open', args),
  sendChat: (args) => ipcRenderer.invoke('chat:send', args),
  interruptChat: (paneId) => ipcRenderer.invoke('chat:interrupt', paneId),
  interceptChat: (args) => ipcRenderer.invoke('chat:intercept', args),
  cancelQueued: (args) => ipcRenderer.invoke('chat:cancelQueued', args),
  cancelCollab: (id) => ipcRenderer.invoke('collab:cancel', id),
  startReview: (args) => ipcRenderer.invoke('review:start', args),
  continueReview: (id) => ipcRenderer.invoke('review:continue', id),
  onConfigChanged: (handler) => on('config:changed', handler),
  showWindow: () => ipcRenderer.invoke('app:show'),
  answerPermission: (args) => ipcRenderer.invoke('chat:permission', args),
  onChatEvent: (handler) => on('chat:event', handler),

  startPty: (args) => ipcRenderer.invoke('pty:start', args),
  writePty: (args) => ipcRenderer.send('pty:write', args),
  resizePty: (args) => ipcRenderer.send('pty:resize', args),
  onPtyData: (handler) => on('pty:data', handler),
  onPtyExit: (handler) => on('pty:exit', handler),

  harnessStatus: () => ipcRenderer.invoke('harness:status'),
  harnessInstall: (scope) => ipcRenderer.invoke('harness:install', scope),
  runUpdates: (args) => ipcRenderer.invoke('updates:run', args),
  onUpdateStatus: (handler) => on('updates:status', handler),
  setAutoUpdate: (enabled) => ipcRenderer.invoke('settings:setAutoUpdate', enabled),
  setCollabAuto: (enabled) => ipcRenderer.invoke('settings:setCollabAuto', enabled),
  zoomStep: (step) => ipcRenderer.invoke('zoom:step', step),
  setTheme: (args) => ipcRenderer.invoke('theme:set', args),
  onZoomChanged: (handler) => on('zoom:changed', handler),

  pickImages: () => ipcRenderer.invoke('file:pickImages'),
  pickPaths: (args) => ipcRenderer.invoke('file:pickPaths', args),
  probeUsage: (agentId) => ipcRenderer.invoke('usage:probe', agentId),
  initialUsage: (agentId) => ipcRenderer.invoke('usage:initial', agentId),

  subagents: (args) => ipcRenderer.invoke('history:subagents', args),
  subTranscript: (args) => ipcRenderer.invoke('history:subTranscript', args),
  transcript: (args) => ipcRenderer.invoke('history:transcript', args),
  checkPaths: (args) => ipcRenderer.invoke('file:check', args),
  openPath: (args) => ipcRenderer.invoke('file:open', args),
  openLink: (url) => ipcRenderer.invoke('link:open', url),
  transcriptPage: (args) => ipcRenderer.invoke('history:page', args),
  transcriptAt: (args) => ipcRenderer.invoke('history:pageAt', args),
  searchConversation: (args) => ipcRenderer.invoke('history:search', args),
  historyKinds: () => ipcRenderer.invoke('history:kinds'),
  historyAll: () => ipcRenderer.invoke('history:all'),

  gitOverview: (cwd) => ipcRenderer.invoke('git:overview', cwd),
  gitDiff: (args) => ipcRenderer.invoke('git:diff', args),
  checkpointList: (cwd) => ipcRenderer.invoke('checkpoint:list', cwd),
  checkpointDiff: (args) => ipcRenderer.invoke('checkpoint:diff', args),
  checkpointPreview: (args) => ipcRenderer.invoke('checkpoint:preview', args),
  checkpointRestore: (args) => ipcRenderer.invoke('checkpoint:restore', args),

  writeClipboard: (text) => ipcRenderer.invoke('clipboard:write', text),
  openFolder: (cwd) => ipcRenderer.invoke('shell:openFolder', cwd),
});
