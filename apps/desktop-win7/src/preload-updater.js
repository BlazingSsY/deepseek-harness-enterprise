'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function isTrustedLocalFileDocument() {
  try {
    return Boolean(window && window.location && window.location.protocol === 'file:');
  } catch (_) {
    return false;
  }
}

if (isTrustedLocalFileDocument()) {
  contextBridge.exposeInMainWorld('win7Updater', {
    getState: () => ipcRenderer.invoke('win7:updater-get-state'),
    check: () => ipcRenderer.invoke('win7:updater-check', { silent: false }),
    download: () => ipcRenderer.invoke('win7:updater-download'),
    cancelDownload: () => ipcRenderer.invoke('win7:updater-cancel-download'),
    install: () => ipcRenderer.invoke('win7:updater-install'),
    openPackageDir: () => ipcRenderer.invoke('win7:updater-open-package-dir'),
    close: () => ipcRenderer.invoke('win7:updater-close'),
    onState: (callback) => {
      if (typeof callback !== 'function') return;
      ipcRenderer.on('win7:updater-state', (_event, state) => {
        try {
          callback(state);
        } catch (_) {
          // Ignore renderer callback errors
        }
      });
    },
  });
}
