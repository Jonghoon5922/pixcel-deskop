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
  onAgent: (fn) => ipcRenderer.on('agent', (_e, data) => fn(data)),
});
