const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);

contextBridge.exposeInMainWorld('pixel', {
  state: call('state'),
  models: call('models'),
  probe: call('probe'),
  saveProfile: call('save-profile'),
  selectProfile: call('select-profile'),
  deleteProfile: call('delete-profile'),
  pickFolder: call('pick-folder'),
  openChat: call('open-chat'),
  deleteChat: call('delete-chat'),
  send: call('send'),
  stop: call('stop'),
  openLink: call('open-link'),
  approve: call('approve'),
  mcpState: call('mcp-state'),
  mcpPreview: call('mcp-preview'),
  mcpAdd: call('mcp-add'),
  mcpEnable: call('mcp-enable'),
  mcpRestart: call('mcp-restart'),
  mcpRemove: call('mcp-remove'),
  mcpTool: call('mcp-tool'),
  builtinState: call('builtin-state'),
  builtinMode: call('builtin-mode'),
  hookState: call('hook-state'),
  hookSave: call('hook-save'),
  onAgent: (fn) => ipcRenderer.on('agent', (_e, data) => fn(data)),
  onMcp: (fn) => ipcRenderer.on('mcp', (_e, data) => fn(data)),
  onBuiltin: (fn) => ipcRenderer.on('builtin', (_e, data) => fn(data)),
  onHooks: (fn) => ipcRenderer.on('hooks', (_e, data) => fn(data)),
});
