// A página pode vir do PC de outra pessoa: ela só vê o endereço de convite e pede
// ações que o programa confere. O acesso pela internet só abre para o servidor deste PC.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  info: () => ipcRenderer.invoke('info'),
  home: () => ipcRenderer.invoke('home'),
  internet: (on) => ipcRenderer.invoke('internet', on),
  onChange: (listener) => { ipcRenderer.on('changed', () => listener()); },
});
