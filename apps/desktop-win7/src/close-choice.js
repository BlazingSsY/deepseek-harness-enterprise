'use strict';

/**
 * Create an independent close-choice controller for one main window.
 * @param {object} deps - Window lifecycle, dialog, and error-reporting collaborators.
 * @returns {{ handleClose: (event: { preventDefault: () => void }) => void, dispose: () => void, isPending: () => boolean }} Controller API.
 */
function createWindowCloseController(deps) {
  let pending = false;
  let disposed = false;

  function shouldBypass() {
    return disposed
      || deps.isQuitting()
      || deps.isSessionEnding()
      || deps.isInstallerQuitting()
      || deps.isWindowDestroyed();
  }

  function handleClose(event) {
    if (shouldBypass()) return;
    event.preventDefault();
    if (pending) {
      deps.focusWindow();
      return;
    }
    pending = true;
    const trayAvailable = Boolean(deps.hasTray());
    const options = {
      type: 'question',
      title: '机载Harness办公助手',
      message: '关闭 机载Harness办公助手？',
      detail: trayAvailable
        ? '最小化到系统托盘后工作区会话将继续保持，可点击右下角托盘图标恢复窗口；退出应用将安全登出并关闭客户端。'
        : '最小化到任务栏后工作区会话将继续保持，可从任务栏恢复窗口；退出应用将安全登出并关闭客户端。',
      buttons: [trayAvailable ? '最小化到托盘' : '最小化', '退出应用', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    };
    Promise.resolve()
      .then(() => {
        if (typeof deps.isWindowMinimized === 'function' && deps.isWindowMinimized()) {
          deps.focusWindow();
        }
        return deps.showMessageBox(options);
      })
      .then((result) => {
        if (shouldBypass()) return;
        const response = result ? result.response : -1;
        if (response === 0) {
          if (deps.hasTray()) deps.hideWindow();
          else deps.minimizeWindow();
        } else if (response === 1) {
          deps.quitApp();
        }
      })
      .catch((err) => {
        if (!disposed && typeof deps.reportError === 'function') deps.reportError(err);
      })
      .finally(() => {
        pending = false;
      });
  }

  function dispose() {
    disposed = true;
  }

  function isPending() {
    return pending;
  }

  return { handleClose, dispose, isPending };
}

module.exports = { createWindowCloseController };
