'use strict';
// The window's API, every call answered by the UI test harness (harness.cjs) instead of the app. The list of functions is read
// from the real preload by the harness, so the page sees exactly the API it gets in the app.
const { contextBridge, ipcRenderer } = require('electron');

const api = {};
for (const name of String(process.env.ORCH_UI_API || '').split(',').filter(Boolean)) {
  if (/^on[A-Z]/.test(name)) {
    api[name] = (callback) => {
      const fn = (_e, payload) => callback(payload);
      ipcRenderer.on('ui:' + name, fn);
      return () => ipcRenderer.removeListener('ui:' + name, fn);
    };
  } else api[name] = (...args) => ipcRenderer.invoke('ui:call', name, args);
}
contextBridge.exposeInMainWorld('orch', api);
