const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const { value, error } = await ipcRenderer.invoke(channel, ...args);
  if (error) throw new Error(error);
  return value;
}

contextBridge.exposeInMainWorld('local', {
  host: () => call('host'),
  connect: (address) => call('connect', address),
  sources: () => call('sources'),
  pick: (choice) => call('pick', choice),
});
