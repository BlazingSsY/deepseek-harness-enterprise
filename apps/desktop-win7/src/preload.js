'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('win7Client', {
  getBootstrap: () => ipcRenderer.invoke('win7:get-bootstrap'),
  updateServerUrl: (serverUrl) => ipcRenderer.invoke('win7:update-server-url', serverUrl),
  fetchCompanies: (payload) => ipcRenderer.invoke('win7:fetch-companies', payload || {}),
  login: (payload) => ipcRenderer.invoke('win7:login', payload),
  changePassword: (payload) => ipcRenderer.invoke('win7:change-password', payload),
  cancelPasswordChange: () => ipcRenderer.invoke('win7:cancel-password-change'),
});
