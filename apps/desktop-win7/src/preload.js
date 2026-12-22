'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function isTrustedLocalFileDocument() {
  try {
    return Boolean(window && window.location && window.location.protocol === 'file:');
  } catch (_) {
    return false;
  }
}

// Never expose privileged login/updater IPC bridges to remote https:// /app/* pages.
if (isTrustedLocalFileDocument()) {
  contextBridge.exposeInMainWorld('win7Client', {
    getBootstrap: () => ipcRenderer.invoke('win7:get-bootstrap'),
    updateServerUrl: (serverUrl) => ipcRenderer.invoke('win7:update-server-url', serverUrl),
    fetchCompanies: (payload) => ipcRenderer.invoke('win7:fetch-companies', payload || {}),
    login: (payload) => ipcRenderer.invoke('win7:login', payload),
    changePassword: (payload) => ipcRenderer.invoke('win7:change-password', payload),
    cancelPasswordChange: () => ipcRenderer.invoke('win7:cancel-password-change'),
    getUpdaterState: () => ipcRenderer.invoke('win7:updater-get-state'),
    checkForUpdate: () => ipcRenderer.invoke('win7:updater-check', { silent: true }),
    openUpdaterWindow: (payload) => ipcRenderer.invoke('win7:updater-open-window', payload || {}),
    onUpdaterState: (callback) => {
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
