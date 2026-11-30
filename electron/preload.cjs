const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gitJares', {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
});
