'use strict';

(function initUpdaterPage() {
  const currentVersionEl = document.getElementById('current-version');
  const rollbackBadgeEl = document.getElementById('rollback-badge');
  const stateBannerEl = document.getElementById('state-banner');
  const releaseBlockEl = document.getElementById('release-block');
  const releaseVersionEl = document.getElementById('release-version');
  const releaseNotesEl = document.getElementById('release-notes');
  const progressBlockEl = document.getElementById('progress-block');
  const progressFillEl = document.getElementById('progress-fill');
  const progressPercentEl = document.getElementById('progress-percent');
  const progressBytesEl = document.getElementById('progress-bytes');
  const verifyStatusEl = document.getElementById('verify-status');
  const errorMessageEl = document.getElementById('error-message');
  const openDirBtn = document.getElementById('open-dir-btn');
  const closeBtn = document.getElementById('close-btn');
  const downloadBtn = document.getElementById('download-btn');
  const installBtn = document.getElementById('install-btn');

  let currentState = null;
  let busy = false;
  let cancelling = false;

  function formatBytes(value) {
    const bytes = Number(value) || 0;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function describeLastApplyResult(result) {
    if (!result || result.ok !== false) return '';
    if (result.phase === 'cancelled') {
      return '上次更新已取消，旧版本未受影响。';
    }
    if (result.oldDirectoryUntouched) {
      const versionText = result.version ? `（目标版本 v${result.version}）` : '';
      const errorText = result.error ? `：${result.error}` : '';
      return `上次更新已中止，原程序未受影响${versionText}${errorText}`;
    }
    const status = result.rolledBack
      ? '已自动回滚至旧版本'
      : (result.partialRollback
        ? '自动回滚未完全成功，请重新安装或联系管理员'
        : '自动回滚未完成，请重新安装或联系管理员');
    const versionText = result.version ? `（目标版本 v${result.version}）` : '';
    const errorText = result.error ? `：${result.error}` : '';
    return `上次更新失败，${status}${versionText}${errorText}`;
  }

  function stateTextFor(state) {
    switch (state.state) {
      case 'idle':
        return state.updateAvailable ? '已发现可用更新。' : '当前已是最新版本。';
      case 'checking':
        return '正在检查更新…';
      case 'available':
        return '发现新版本，请点击“下载更新”手动下载。';
      case 'downloading':
        return '正在下载更新包…';
      case 'verifying':
        return '正在校验更新包 SHA-256 完整性…';
      case 'ready':
        return '更新包已下载并通过 SHA-256 校验，可手动确认安装。';
      case 'installing':
        if (state.installerLaunched) {
          return state.isPortable
            ? '正在启动本地更新替换，应用即将重新启动…'
            : '安装向导已启动，当前程序可继续使用；如取消向导，已下载的安装包会保留。';
        }
        return '正在准备安装…';
      case 'error':
        return state.error || '更新过程发生错误，请稍后重试。';
      default:
        return '正在准备检查更新…';
    }
  }

  function render(state) {
    currentState = state;
    if (!state) return;
    const hasCached = Boolean(state && (state.hasCachedPackage || state.cachedPath));

    const currentVersion = state.currentVersion && state.currentVersion.displayVersion
      ? state.currentVersion.displayVersion
      : '0.0.0';
    currentVersionEl.textContent = `当前版本：v${currentVersion}`;

    const hasRelease = Boolean(state.release);
    const releaseVersion = hasRelease
      ? (state.release.displayVersion || state.release.appVersion || '')
      : '';
    rollbackBadgeEl.classList.toggle('hidden', !(hasRelease && state.isRollback));
    releaseBlockEl.classList.toggle('hidden', !hasRelease);
    if (hasRelease) {
      releaseVersionEl.textContent = `v${releaseVersion}`;
      releaseNotesEl.textContent = state.release.releaseNotes || '暂无更新说明';
    }

    const lastApplyFailureText = state.lastApplyResult && state.lastApplyResult.ok === false
      ? describeLastApplyResult(state.lastApplyResult)
      : '';
    const baseStateText = stateTextFor(state);
    stateBannerEl.textContent = lastApplyFailureText && state.state !== 'error'
      ? `${baseStateText} ${lastApplyFailureText}`
      : baseStateText;
    stateBannerEl.classList.toggle('error', state.state === 'error' || Boolean(lastApplyFailureText));
    stateBannerEl.classList.toggle('success', !lastApplyFailureText && (state.state === 'ready' || state.state === 'installing'));

    const progress = state.progress || { receivedBytes: 0, totalBytes: 0, percent: 0 };
    const downloadingStates = ['downloading', 'verifying', 'ready'];
    const showProgress = hasRelease && (downloadingStates.includes(state.state) || state.state === 'installing');
    progressBlockEl.classList.toggle('hidden', !showProgress);
    if (showProgress) {
      const percent = Math.max(0, Math.min(100, Math.round(Number(progress.percent) || 0)));
      progressFillEl.style.width = `${percent}%`;
      progressPercentEl.textContent = `${percent}%`;
      const received = Number(progress.receivedBytes) || 0;
      const total = Number(progress.totalBytes) || Number(state.release && state.release.artifact ? state.release.artifact.sizeBytes : 0) || 0;
      progressBytesEl.textContent = `${formatBytes(received)} / ${formatBytes(total)}`;
    }

    const showVerify = hasRelease && (downloadingStates.includes(state.state) || state.state === 'installing' || state.state === 'error');
    verifyStatusEl.classList.toggle('hidden', !showVerify);
    verifyStatusEl.classList.remove('ok', 'fail');
    if (showVerify) {
      if (state.state === 'verifying') {
        verifyStatusEl.textContent = 'SHA-256 校验：正在校验…';
      } else if (state.sha256Verified) {
        verifyStatusEl.textContent = 'SHA-256 校验：已通过';
        verifyStatusEl.classList.add('ok');
      } else if (state.state === 'error' && state.error && state.error.indexOf('SHA-256') !== -1) {
        verifyStatusEl.textContent = 'SHA-256 校验：失败';
        verifyStatusEl.classList.add('fail');
      } else {
        verifyStatusEl.textContent = 'SHA-256 校验：等待校验';
      }
    }

    const currentErrorText = state.state === 'error' ? state.error || '' : '';
    const errorText = [currentErrorText, lastApplyFailureText].filter(Boolean).join('\n');
    errorMessageEl.classList.toggle('hidden', !errorText);
    errorMessageEl.textContent = errorText;

    const isDownloading = state.state === 'downloading';
    const canDownload = hasRelease && (state.state === 'available' || (state.state === 'error' && !hasCached));
    downloadBtn.classList.toggle('hidden', !isDownloading && !canDownload);
    downloadBtn.textContent = isDownloading ? '取消下载' : (state.state === 'error' ? '重新下载更新' : '下载更新');
    downloadBtn.disabled = isDownloading
      ? cancelling
      : (busy || ['checking', 'verifying', 'installing', 'ready'].includes(state.state));

    const isNsisInstalling = state.state === 'installing' && !state.isPortable && state.installerLaunched;
    const canInstall = hasRelease && hasCached
      && (state.state === 'ready' || isNsisInstalling);
    installBtn.classList.toggle('hidden', !(canInstall || (state.state === 'installing' && state.isPortable)));
    if (state.state === 'installing' && state.isPortable) {
      installBtn.disabled = true;
      installBtn.textContent = '正在更新并重启…';
    } else if (isNsisInstalling) {
      installBtn.disabled = true;
      installBtn.textContent = '安装向导已启动';
    } else {
      installBtn.disabled = busy || !canInstall;
      if (state.isPortable) {
        installBtn.textContent = '立即更新并重启';
      } else {
        installBtn.textContent = '启动安装向导';
      }
    }

    const canOpenDir = hasCached && ['ready', 'error', 'installing'].includes(state.state);
    openDirBtn.classList.toggle('hidden', !canOpenDir);
    openDirBtn.disabled = busy;
  }

  downloadBtn.addEventListener('click', async () => {
    if (!currentState) return;
    if (currentState.state === 'downloading') {
      if (cancelling) return;
      cancelling = true;
      render(currentState);
      try {
        await window.win7Updater.cancelDownload();
      } catch (_) {
        // State update will be delivered via IPC
      } finally {
        cancelling = false;
        if (currentState) render(currentState);
      }
      return;
    }
    if (busy) return;
    busy = true;
    render(currentState);
    try {
      const snapshot = await window.win7Updater.download();
      if (snapshot) render(snapshot);
    } catch (_) {
      // Errors are delivered through state broadcast
    } finally {
      busy = false;
      if (currentState) render(currentState);
    }
  });

  installBtn.addEventListener('click', async () => {
    if (!currentState || busy) return;
    const hasCurrentCached = Boolean(currentState && (currentState.hasCachedPackage || currentState.cachedPath));
    if (!hasCurrentCached) return;
    if (currentState.state === 'installing') return;
    busy = true;
    render(currentState);
    try {
      const result = await window.win7Updater.install();
      if (result && result.snapshot) render(result.snapshot);
      if (result && result.ok === false && result.error) {
        errorMessageEl.textContent = result.error;
        errorMessageEl.classList.remove('hidden');
      }
    } catch (_) {
      // Errors are delivered through state broadcast
    } finally {
      busy = false;
      if (currentState) render(currentState);
    }
  });

  openDirBtn.addEventListener('click', async () => {
    try {
      await window.win7Updater.openPackageDir();
    } catch (_) {
      // Ignore open directory failures
    }
  });

  closeBtn.addEventListener('click', () => {
    window.win7Updater.close().catch(() => {});
  });

  window.win7Updater.onState((state) => {
    render(state);
  });

  window.win7Updater.getState()
    .then((state) => {
      render(state);
    })
    .catch(() => {
      stateBannerEl.textContent = '无法获取更新状态，请稍后重试。';
      stateBannerEl.classList.add('error');
    });
})();
