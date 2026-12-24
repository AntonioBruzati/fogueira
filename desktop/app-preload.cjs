// A página pode vir do PC de outra pessoa: ela recebe só o endereço de convite e o botão de voltar.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  info: () => ipcRenderer.invoke('info'),
  home: () => ipcRenderer.invoke('home'),
});
