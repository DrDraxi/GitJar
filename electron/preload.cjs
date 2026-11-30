const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gitJares', {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  onOpenRoute: (cb) => {
    const listener = (_e, route) => cb(String(route));
    ipcRenderer.on('open-route', listener);
    return () => ipcRenderer.removeListener('open-route', listener);
  },
});
