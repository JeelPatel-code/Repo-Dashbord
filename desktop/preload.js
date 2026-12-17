// The only things the page may ask the desktop app to do. The page itself has no access to Node.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  pickFolder: () => ipcRenderer.invoke('rd:pickFolder'),
  getSettings: () => ipcRenderer.invoke('rd:getSettings'),
  setSetting: (key, value) => ipcRenderer.invoke('rd:setSetting', key, value),
  openDataFolder: () => ipcRenderer.invoke('rd:openDataFolder'),
  importSettings: () => ipcRenderer.invoke('rd:importSettings'),
});
