'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const downloader = require('./update-downloader');
const zipExtractor = require('./zip-extractor');

const TARGET_KEYS = {
  WIN_NSIS: 'win-x64-nsis',
  WIN_PORTABLE_ZIP: 'win-x64-portable-zip',
};

const UPDATE_STATES = {
  IDLE: 'idle',
  CHECKING: 'checking',
  AVAILABLE: 'available',
  DOWNLOADING: 'downloading',
  VERIFYING: 'verifying',
  READY: 'ready',
  INSTALLING: 'installing',
  ERROR: 'error',
};

const UPDATER_TEMP_PREFIX = 'dsh-win7-updater-';
const LAST_APPLY_RESULT_RELATIVE = path.join('updates', 'last-apply-result.json');
const DEFAULT_MAX_EXTRACT_BYTES = 2 * 1024 * 1024 * 1024;

function withNoAsar(fn) {
  const previous = process.noAsar;
  process.noAsar = true;
  try {
    return fn();
  } finally {
    process.noAsar = previous;
  }
}

function displayVersionOf(appVersion, revision) {
  const base = String(appVersion || '0.0.0');
  const rev = Number.isFinite(Number(revision)) ? Math.max(0, Math.floor(Number(revision))) : 0;
  return rev > 0 ? `${base}-kylin.${rev}` : base;
}

const UPDATER_RUNTIME_EXTENSIONS = new Set(['.dll', '.dat', '.bin', '.pak']);
const UPDATER_RUNTIME_SKIP_NAMES = new Set([
  'portable.flag',
  'ca.pem',
  'win7-client.config.json',
]);

function copyUpdaterHostRuntime({ execPath, updaterDir, hostExeName = 'updater-host.exe', runtimeSourceDir = null }) {
  if (typeof execPath !== 'string' || !execPath || !fs.existsSync(execPath)) {
    throw new Error('无法定位当前应用程序可执行文件，无法准备本地更新宿主');
  }
  if (typeof updaterDir !== 'string' || !updaterDir) {
    throw new Error('缺少更新宿主临时目录');
  }
  fs.mkdirSync(updaterDir, { recursive: true });
  const hostExePath = path.join(updaterDir, hostExeName);
  fs.copyFileSync(execPath, hostExePath);

  const sourceDir = runtimeSourceDir || path.dirname(execPath);
  const copiedRuntimeFiles = [];
  let entries = [];
  try {
    entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch (_) {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry || !entry.isFile()) continue;
    const lowerName = entry.name.toLowerCase();
    if (UPDATER_RUNTIME_SKIP_NAMES.has(lowerName)) continue;
    if (lowerName === hostExeName.toLowerCase()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!UPDATER_RUNTIME_EXTENSIONS.has(ext)) continue;
    const fromPath = path.join(sourceDir, entry.name);
    const toPath = path.join(updaterDir, entry.name);
    if (path.resolve(fromPath) === path.resolve(toPath)) continue;
    fs.copyFileSync(fromPath, toPath);
    copiedRuntimeFiles.push(entry.name);
  }
  return { hostExePath, copiedRuntimeFiles };
}

function createCurrentVersion(appVersion, revision) {
  const base = String(appVersion || '0.0.0');
  const rev = Number.isFinite(Number(revision)) ? Math.max(0, Math.floor(Number(revision))) : 0;
  return {
    appVersion: base,
    revision: rev,
    displayVersion: displayVersionOf(base, rev),
  };
}

function cloneSnapshot(snapshot) {
  return Object.assign({}, snapshot, {
    currentVersion: Object.assign({}, snapshot.currentVersion),
    progress: Object.assign({}, snapshot.progress),
    release: snapshot.release ? Object.assign({}, snapshot.release) : null,
    lastApplyResult: snapshot.lastApplyResult ? Object.assign({}, snapshot.lastApplyResult) : null,
  });
}

function lastApplyResultPath(userDataDir) {
  return path.join(userDataDir, LAST_APPLY_RESULT_RELATIVE);
}

function readLastApplyResult(userDataDir) {
  if (!userDataDir) return null;
  try {
    const filePath = lastApplyResultPath(userDataDir);
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

async function cleanupStaleUpdaterDirs(tempRoot = os.tmpdir()) {
  const root = path.resolve(tempRoot || os.tmpdir());
  const removed = [];
  let entries;
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (_) {
    return removed;
  }
  for (const entry of entries) {
    if (!entry.name.startsWith(UPDATER_TEMP_PREFIX)) continue;
    if (!entry.isDirectory()) continue;
    const fullPath = path.resolve(root, entry.name);
    if (path.dirname(fullPath) !== root) continue;
    try {
      await fs.promises.rm(fullPath, { recursive: true, force: true });
      removed.push(fullPath);
    } catch (_) {
      // Best-effort cleanup: stale temp dirs never block startup
    }
  }
  return removed;
}

function errorMessageOf(err, fallback) {
  const base = fallback || '更新操作失败';
  const raw = err && typeof err.message === 'string' ? err.message.trim() : '';
  if (!raw) return base;
  if (/[\u4e00-\u9fff]/.test(raw)) return raw;
  return `${base}：${raw}`;
}

class UpdateManager {
  constructor(options = {}) {
    this.app = options.app || null;
    this.getRuntimeConfig = typeof options.getRuntimeConfig === 'function'
      ? options.getRuntimeConfig
      : () => (options.runtimeConfig || {});
    this.portableInfo = options.portableInfo || { isPortable: false, execDir: '', userDataDir: null };
    this.userDataDir = options.userDataDir
      || (this.portableInfo && this.portableInfo.userDataDir)
      || (this.app && typeof this.app.getPath === 'function' ? this.app.getPath('userData') : '');
    const appExePath = this.app && typeof this.app.getPath === 'function'
      ? this.app.getPath('exe')
      : process.execPath;
    this.execDir = options.execDir
      || (this.portableInfo && this.portableInfo.isPortable && this.portableInfo.execDir)
      || path.dirname(appExePath || process.execPath);
    this.exeName = options.exeName || path.basename(appExePath || process.execPath);
    this.appVersion = options.appVersion
      || (this.app && typeof this.app.getVersion === 'function' ? this.app.getVersion() : '0.0.0');
    this.revision = Number.isFinite(Number(options.revision)) ? Math.max(0, Math.floor(Number(options.revision))) : 0;
    this.targetKey = this.portableInfo && this.portableInfo.isPortable
      ? TARGET_KEYS.WIN_PORTABLE_ZIP
      : TARGET_KEYS.WIN_NSIS;

    // Strictly two-stage manual update: never auto-download and never auto-install on quit.
    this.autoDownload = false;
    this.autoInstallOnAppQuit = false;

    this.logger = options.logger || console;
    this.shell = options.shell || null;
    this.spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : childProcess.spawn;
    this.execPath = options.execPath || process.execPath;
    this.runtimeSourceDir = options.runtimeSourceDir || null;
    this.helperSourcePath = options.helperSourcePath || path.join(__dirname, 'portable-apply.js');
    this.tempRoot = options.tempRoot || os.tmpdir();
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.randomBytes = typeof options.randomBytes === 'function'
      ? options.randomBytes
      : (size) => crypto.randomBytes(size);

    this.checkForUpdateImpl = typeof options.checkForUpdate === 'function'
      ? options.checkForUpdate
      : downloader.checkForUpdate;
    this.downloadArtifactImpl = typeof options.downloadArtifact === 'function'
      ? options.downloadArtifact
      : downloader.downloadArtifact;
    this.verifySha256Impl = typeof options.sha256File === 'function'
      ? options.sha256File
      : downloader.sha256File;
    this.extractZipImpl = typeof options.extractZip === 'function'
      ? options.extractZip
      : zipExtractor.extractZip;
    this.maxExtractBytes = Number.isFinite(Number(options.maxExtractBytes)) && Number(options.maxExtractBytes) > 0
      ? Math.floor(Number(options.maxExtractBytes))
      : DEFAULT_MAX_EXTRACT_BYTES;

    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};
    this.isQuitting = typeof options.isQuitting === 'function' ? options.isQuitting : () => false;
    this.helperReadyTimeoutMs = Number.isFinite(Number(options.helperReadyTimeoutMs)) && Number(options.helperReadyTimeoutMs) > 0
      ? Number(options.helperReadyTimeoutMs)
      : 15000;
    this.helperCancelWaitMs = Number.isFinite(Number(options.helperCancelWaitMs)) && Number(options.helperCancelWaitMs) > 0
      ? Number(options.helperCancelWaitMs)
      : 1000;
    this.helperCancelPollMs = Number.isFinite(Number(options.helperCancelPollMs)) && Number(options.helperCancelPollMs) > 0
      ? Number(options.helperCancelPollMs)
      : 50;
    this.killProcess = typeof options.killProcess === 'function'
      ? options.killProcess
      : (pid) => process.kill(pid);
    this.isProcessAlive = typeof options.isProcessAlive === 'function'
      ? options.isProcessAlive
      : (pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (err) {
            return Boolean(err && err.code === 'EPERM');
          }
        };
    this.waitForHelperReady = options.waitForHelperReady === true;
    this._nsisInstallPending = false;
    this._listeners = new Set();
    this._abortController = null;
    this._silentCheckDone = false;
    this._lastApplyResult = null;
    this._state = this._createInitialState();
  }

  _createInitialState() {
    const currentVersion = createCurrentVersion(this.appVersion, this.revision);
    return {
      state: UPDATE_STATES.IDLE,
      targetKey: this.targetKey,
      isPortable: Boolean(this.portableInfo && this.portableInfo.isPortable),
      currentVersion,
      updateAvailable: false,
      isRollback: false,
      release: null,
      progress: { receivedBytes: 0, totalBytes: 0, percent: 0 },
      sha256Verified: false,
      cachedPath: '',
      installerLaunched: false,
      error: '',
      autoDownload: false,
      autoInstallOnAppQuit: false,
      lastApplyResult: null,
      updatedAt: this.now(),
    };
  }

  getSnapshot() {
    return cloneSnapshot(this._state);
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  _setState(patch) {
    const nextPatch = Object.assign({}, patch);
    nextPatch.updatedAt = this.now();
    this._state = Object.assign({}, this._state, nextPatch);
    const snapshot = this.getSnapshot();
    for (const listener of this._listeners) {
      try {
        listener(snapshot);
      } catch (_) {
        // Ignore listener errors
      }
    }
    try {
      this.onStateChange(snapshot);
    } catch (_) {
      // Ignore UI notification errors
    }
    return snapshot;
  }

  _runtimeConfig() {
    const cfg = this.getRuntimeConfig() || {};
    return {
      serverUrl: cfg.serverUrl || '',
      clientKey: cfg.clientKey || '',
      caPem: cfg.caPem || null,
    };
  }

  async startupCleanup() {
    const removed = await cleanupStaleUpdaterDirs(this.tempRoot);
    const lastApplyResult = readLastApplyResult(this.userDataDir);
    this._lastApplyResult = lastApplyResult;
    if (lastApplyResult) {
      this._setState({ lastApplyResult });
    }
    return { removed, lastApplyResult };
  }

  async check(options = {}) {
    const silent = Boolean(options && options.silent);
    if (silent) {
      if (this._silentCheckDone) return this.getSnapshot();
      this._silentCheckDone = true;
    }
    const activeStates = [
      UPDATE_STATES.CHECKING,
      UPDATE_STATES.DOWNLOADING,
      UPDATE_STATES.VERIFYING,
      UPDATE_STATES.INSTALLING,
    ];
    if (activeStates.includes(this._state.state)) {
      return this.getSnapshot();
    }

    const cfg = this._runtimeConfig();
    this._setState({
      state: UPDATE_STATES.CHECKING,
      error: '',
      progress: { receivedBytes: 0, totalBytes: 0, percent: 0 },
    });

    try {
      const result = await this.checkForUpdateImpl({
        serverUrl: cfg.serverUrl,
        clientKey: cfg.clientKey,
        caPem: cfg.caPem,
        targetKey: this.targetKey,
        appVersion: this.appVersion,
        revision: this.revision,
      });

      const release = result && result.release && typeof result.release === 'object'
        ? result.release
        : null;
      const updateAvailable = Boolean(result && result.updateAvailable && release && release.artifact);
      if (!updateAvailable) {
        return this._setState({
          state: UPDATE_STATES.IDLE,
          updateAvailable: false,
          isRollback: false,
          release: null,
          cachedPath: '',
          sha256Verified: false,
          installerLaunched: false,
          progress: { receivedBytes: 0, totalBytes: 0, percent: 0 },
          error: '',
        });
      }

      const artifact = release.artifact;
      const isRollback = Boolean(result.isRollback);
      const cacheCheck = await downloader.verifyCachedArtifact({
        userDataDir: this.userDataDir,
        targetKey: this.targetKey,
        artifactId: artifact.artifactId,
        filename: artifact.filename,
        expectedSha256: artifact.sha256,
      });

      if (cacheCheck.valid && cacheCheck.paths) {
        let cachedSize = Number(artifact.sizeBytes) > 0 ? Math.floor(Number(artifact.sizeBytes)) : 0;
        try {
          cachedSize = fs.statSync(cacheCheck.paths.filePath).size;
        } catch (_) {
          // Keep declared size if stat fails
        }
        return this._setState({
          state: UPDATE_STATES.READY,
          updateAvailable: true,
          isRollback,
          release,
          cachedPath: cacheCheck.paths.filePath,
          sha256Verified: true,
          installerLaunched: false,
          progress: {
            receivedBytes: cachedSize,
            totalBytes: cachedSize || (Number(artifact.sizeBytes) || 0),
            percent: 100,
          },
          error: '',
        });
      }

      return this._setState({
        state: UPDATE_STATES.AVAILABLE,
        updateAvailable: true,
        isRollback,
        release,
        cachedPath: '',
        sha256Verified: false,
        installerLaunched: false,
        progress: { receivedBytes: 0, totalBytes: 0, percent: 0 },
        error: '',
      });
    } catch (err) {
      return this._setState({
        state: UPDATE_STATES.ERROR,
        error: errorMessageOf(err, '检查更新失败，请检查企业内网连接'),
        installerLaunched: false,
      });
    }
  }

  async download() {
    if ([UPDATE_STATES.DOWNLOADING, UPDATE_STATES.VERIFYING, UPDATE_STATES.INSTALLING].includes(this._state.state)) {
      return this.getSnapshot();
    }
    if (this._state.state === UPDATE_STATES.READY) {
      return this.getSnapshot();
    }
    if (!this._state.release || !this._state.release.artifact) {
      return this._setState({
        state: UPDATE_STATES.ERROR,
        error: '当前没有可下载的更新，请先检查更新',
      });
    }
    if (this._state.state !== UPDATE_STATES.AVAILABLE && !(this._state.state === UPDATE_STATES.ERROR && !this._state.cachedPath)) {
      return this.getSnapshot();
    }

    const cfg = this._runtimeConfig();
    const release = this._state.release;
    const artifact = release.artifact;

    let controller = null;
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      this._abortController = controller;
    }

    this._setState({
      state: UPDATE_STATES.DOWNLOADING,
      error: '',
      sha256Verified: false,
      installerLaunched: false,
      progress: { receivedBytes: 0, totalBytes: Number(artifact.sizeBytes) || 0, percent: 0 },
    });

    try {
      const result = await this.downloadArtifactImpl({
        serverUrl: cfg.serverUrl,
        clientKey: cfg.clientKey,
        caPem: cfg.caPem,
        targetKey: this.targetKey,
        artifact,
        userDataDir: this.userDataDir,
        displayVersion: release.displayVersion || '',
        signal: controller ? controller.signal : null,
        onProgress: (progress) => {
          if (!progress) return;
          this._setState({
            progress: {
              receivedBytes: Number(progress.receivedBytes) || 0,
              totalBytes: Number(progress.totalBytes) || Number(artifact.sizeBytes) || 0,
              percent: Number.isFinite(Number(progress.percent)) ? Number(progress.percent) : 0,
            },
          });
        },
        onVerifying: () => {
          this._setState({ state: UPDATE_STATES.VERIFYING });
        },
      });

      const finalSize = result && Number.isFinite(Number(result.sizeBytes))
        ? Number(result.sizeBytes)
        : Number(artifact.sizeBytes) || 0;
      return this._setState({
        state: UPDATE_STATES.READY,
        cachedPath: result && result.cachedPath ? result.cachedPath : '',
        sha256Verified: true,
        installerLaunched: false,
        progress: {
          receivedBytes: finalSize,
          totalBytes: finalSize,
          percent: 100,
        },
        error: '',
      });
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || err.code === 'aborted');
      if (aborted) {
        return this._setState({
          state: UPDATE_STATES.AVAILABLE,
          progress: { receivedBytes: 0, totalBytes: Number(artifact.sizeBytes) || 0, percent: 0 },
          error: '',
        });
      }
      return this._setState({
        state: UPDATE_STATES.ERROR,
        cachedPath: '',
        sha256Verified: false,
        installerLaunched: false,
        error: errorMessageOf(err, '下载更新失败，请检查网络后重试'),
      });
    } finally {
      this._abortController = null;
    }
  }

  cancelDownload() {
    if (!this._abortController) return false;
    try {
      this._abortController.abort();
      return true;
    } catch (_) {
      return false;
    }
  }

  _isExecDirWritable() {
    const probe = path.join(
      this.execDir,
      `.win7-update-write-test-${this.randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      fs.writeFileSync(probe, 'ok', 'utf8');
      fs.unlinkSync(probe);
      return true;
    } catch (_) {
      try {
        fs.rmSync(probe, { force: true });
      } catch (_e) {
        // Ignore cleanup errors
      }
      return false;
    }
  }

  _makeError(message, code) {
    const err = new Error(message);
    if (code) err.code = code;
    return err;
  }

  async install() {
    if ([UPDATE_STATES.CHECKING, UPDATE_STATES.DOWNLOADING, UPDATE_STATES.VERIFYING].includes(this._state.state)) {
      throw this._makeError('请等待当前更新操作完成后再安装', 'busy');
    }
    const release = this._state.release;
    const cachedPath = this._state.cachedPath;
    if (!release || !release.artifact) {
      const err = this._makeError('当前没有可安装的更新', 'no_release');
      this._setState({ state: UPDATE_STATES.ERROR, error: err.message });
      throw err;
    }
    if (!cachedPath || !fs.existsSync(cachedPath)) {
      const err = this._makeError('更新包缓存不存在，请重新下载更新', 'cache_missing');
      this._setState({
        state: UPDATE_STATES.ERROR,
        cachedPath: '',
        sha256Verified: false,
        error: err.message,
      });
      throw err;
    }
    const isNsis = this.targetKey === TARGET_KEYS.WIN_NSIS;
    if (isNsis && this._state.state === UPDATE_STATES.INSTALLING && this._state.installerLaunched === true) {
      // One installer wizard at a time: ignore repeated clicks until the wizard exits/cancels.
      return this.getSnapshot();
    }
    if (isNsis && this._nsisInstallPending) {
      return this.getSnapshot();
    }
    if (this._state.state === UPDATE_STATES.INSTALLING && isNsis) {
      // Allow re-launching the NSIS wizard if the user cancelled it earlier.
    } else if (this._state.state !== UPDATE_STATES.READY) {
      const err = this._makeError('更新包尚未就绪，请先下载并校验更新', 'not_ready');
      this._setState({ state: UPDATE_STATES.ERROR, error: err.message });
      throw err;
    }

    if (isNsis) this._nsisInstallPending = true;
    try {
      // Always re-verify the cached package SHA-256 before launching any installer.
      let actualSha;
      try {
        actualSha = await this.verifySha256Impl(cachedPath);
      } catch (_) {
        actualSha = '';
      }
      const expectedSha = String(release.artifact.sha256 || '').trim().toLowerCase();
      if (!actualSha || actualSha.toLowerCase() !== expectedSha) {
        try {
          fs.rmSync(cachedPath, { force: true });
          fs.rmSync(`${cachedPath}.meta.json`, { force: true });
        } catch (_) {
          // Ignore cleanup errors
        }
        const err = this._makeError('安装包完整性校验失败（SHA-256 不匹配），请重新下载更新', 'checksum_mismatch');
        this._setState({
          state: UPDATE_STATES.ERROR,
          cachedPath: '',
          sha256Verified: false,
          installerLaunched: false,
          error: err.message,
        });
        throw err;
      }

      if (isNsis) {
        let child;
        try {
          child = this.spawnImpl(cachedPath, [], { detached: true, stdio: 'ignore' });
        } catch (err) {
          const message = `无法启动安装向导: ${errorMessageOf(err, '未知错误')}`;
          this._setState({
            state: UPDATE_STATES.ERROR,
            sha256Verified: true,
            installerLaunched: false,
            error: message,
          });
          throw this._makeError(message, 'nsis_launch_failed');
        }
        this._watchNsisChild(child);
        if (child && typeof child.unref === 'function') child.unref();
        // NSIS wizard runs independently; the current main process never exits here.
        return this._setState({
          state: UPDATE_STATES.INSTALLING,
          sha256Verified: true,
          installerLaunched: true,
          error: '',
        });
      }
    } finally {
      if (isNsis) this._nsisInstallPending = false;
    }

    // Portable ZIP flow: validate writability, pre-extract staging, deploy helper, then quit.
    this._setState({
      state: UPDATE_STATES.INSTALLING,
      sha256Verified: true,
      installerLaunched: false,
      error: '',
    });

    try {
      if (!this._isExecDirWritable()) {
        throw this._makeError(
          '当前安装目录不可写，无法自动更新。请将程序移至可写目录或以管理员身份运行后重试。',
          'exec_dir_not_writable',
        );
      }

      // Read helper source bytes BEFORE enabling noAsar: in packaged mode this path lives
      // inside the app's own app.asar and requires Electron's asar-aware fs wrapper.
      let helperSourceBytes;
      try {
        helperSourceBytes = fs.readFileSync(this.helperSourcePath);
      } catch (err) {
        throw this._makeError(
          `无法读取内置更新辅助程序（portable-apply.js）：${errorMessageOf(err, '文件读取失败')}`,
          'helper_read_failed',
        );
      }

      const stagingDir = path.join(this.execDir, '.update-staging');
      const updaterDir = path.join(
        this.tempRoot,
        `${UPDATER_TEMP_PREFIX}${this.randomBytes(8).toString('hex')}`,
      );
      const prepared = withNoAsar(() => {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch (_) {
          // Best-effort cleanup of previous staging content
        }
        fs.mkdirSync(stagingDir, { recursive: true });
        this.extractZipImpl(cachedPath, stagingDir, { maxTotalBytes: this.maxExtractBytes });

        const stagedExe = path.join(stagingDir, this.exeName);
        const stagedAsar = path.join(stagingDir, 'resources', 'app.asar');
        let exeOk = false;
        let asarOk = false;
        try {
          exeOk = fs.statSync(stagedExe).isFile();
          asarOk = fs.statSync(stagedAsar).isFile();
        } catch (_) {
          exeOk = false;
          asarOk = false;
        }
        if (!exeOk || !asarOk) {
          throw this._makeError(
            '更新包内容不完整，缺少主程序或核心资源文件（resources/app.asar），已取消本地替换',
            'invalid_update_package',
          );
        }

        fs.mkdirSync(updaterDir, { recursive: true });
        const { hostExePath } = copyUpdaterHostRuntime({
          execPath: this.execPath,
          updaterDir,
          runtimeSourceDir: this.runtimeSourceDir,
        });
        const helperTargetPath = path.join(updaterDir, 'portable-apply.js');
        const planPath = path.join(updaterDir, 'apply-plan.json');
        fs.writeFileSync(helperTargetPath, helperSourceBytes);

        const resultPath = lastApplyResultPath(this.userDataDir);
        try {
          fs.mkdirSync(path.dirname(resultPath), { recursive: true });
        } catch (_) {
          // portable-apply also creates parent directories when writing the result file
        }
        const readyPath = path.join(updaterDir, 'helper.ready');
        const cancelPath = path.join(updaterDir, 'helper.cancel');
        const plan = {
          execDir: this.execDir,
          exeName: this.exeName,
          pid: process.pid,
          timeoutMs: 30000,
          pollIntervalMs: 200,
          stagingDir,
          backupDir: path.join(this.execDir, '.update-backup'),
          userDataDir: this.userDataDir,
          resultPath,
          updaterDir,
          readyPath,
          cancelPath,
          version: release.displayVersion || '',
          artifactId: release.artifact.artifactId || '',
          createdAt: this.now(),
        };
        fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');
        return { hostExePath, planPath, updaterDir, readyPath, cancelPath };
      });

      const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
      const child = this.spawnImpl(
        prepared.hostExePath,
        ['portable-apply.js', 'apply-plan.json'],
        {
          detached: true,
          stdio: 'ignore',
          cwd: prepared.updaterDir,
          env,
        },
      );
      let helperLaunchError = null;
      let helperExitedEarly = false;
      let helperExitInfo = null;
      let helperReadyObserved = false;
      if (child && typeof child.once === 'function') {
        child.once('error', (err) => {
          if (!helperReadyObserved) {
            helperLaunchError = err || new Error('helper launch failed');
            return;
          }
          if (typeof this.isQuitting === 'function' && this.isQuitting()) return;
          const message = `无法启动更新辅助程序: ${errorMessageOf(err, '未知错误')}`;
          this._setState({
            state: UPDATE_STATES.ERROR,
            sha256Verified: true,
            installerLaunched: false,
            error: message,
          });
        });
        child.once('exit', (code, signal) => {
          helperExitedEarly = true;
          helperExitInfo = { code, signal };
        });
      }
      if (child && typeof child.unref === 'function') child.unref();

      const shouldWaitForHelper = Boolean(child && typeof child.once === 'function') || this.waitForHelperReady === true;
      if (shouldWaitForHelper) {
        const readyPath = prepared.readyPath;
        const timeoutMs = this.helperReadyTimeoutMs;
        const startedAt = Date.now();
        // eslint-disable-next-line no-constant-condition
        while (true) {
          if (fs.existsSync(readyPath)) break;
          let failureMessage = '';
          let failureCode = 'helper_launch_failed';
          if (helperLaunchError) {
            failureMessage = `无法启动更新辅助程序: ${errorMessageOf(helperLaunchError, '未知错误')}`;
          } else if (helperExitedEarly) {
            const detail = helperExitInfo && helperExitInfo.signal
              ? `（信号 ${helperExitInfo.signal}）`
              : `（退出码 ${helperExitInfo ? helperExitInfo.code : 'unknown'}）`;
            failureMessage = `更新辅助程序在就绪前提前退出${detail}`;
            failureCode = 'helper_exited_before_ready';
          } else if (Date.now() - startedAt >= timeoutMs) {
            failureMessage = `等待更新辅助程序就绪超时（${timeoutMs}ms），已取消自动更新`;
            failureCode = 'helper_ready_timeout';
          }
          if (failureMessage) {
            await this._cancelHelperProcess({
              child,
              cancelPath: prepared.cancelPath,
              alreadyExited: helperExitedEarly,
            });
            withNoAsar(() => {
              try {
                fs.rmSync(prepared.updaterDir, { recursive: true, force: true });
              } catch (_) {
                // Best-effort cleanup of the helper temp directory
              }
              try {
                fs.rmSync(stagingDir, { recursive: true, force: true });
              } catch (_) {
                // Avoid leaving a full extracted .update-staging directory behind
              }
            });
            const error = this._makeError(failureMessage, failureCode);
            this._setState({
              state: UPDATE_STATES.ERROR,
              sha256Verified: true,
              installerLaunched: false,
              error: failureMessage,
            });
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        helperReadyObserved = true;
      }

      this._setState({
        state: UPDATE_STATES.INSTALLING,
        installerLaunched: true,
        error: '',
      });
      if (this.app && typeof this.app.quit === 'function') {
        this.app.quit();
      }
      return this.getSnapshot();
    } catch (err) {
      const code = err && err.code ? err.code : 'portable_install_failed';
      const message = errorMessageOf(err, '安装更新失败，请检查目录权限或磁盘空间后重试');
      this._setState({
        state: UPDATE_STATES.ERROR,
        sha256Verified: true,
        installerLaunched: false,
        error: message,
      });
      if (err && err.message === message) {
        if (!err.code) err.code = code;
        throw err;
      }
      throw this._makeError(message, code);
    }
  }

  async _cancelHelperProcess({ child, cancelPath, alreadyExited }) {
    try {
      if (cancelPath) {
        fs.mkdirSync(path.dirname(cancelPath), { recursive: true });
        fs.writeFileSync(
          cancelPath,
          JSON.stringify({ cancelledAt: this.now(), reason: 'helper_aborted' }, null, 2),
          'utf8',
        );
      }
    } catch (_) {
      // Best-effort cancellation marker; kill/cleanup still proceeds.
    }
    if (!child || !child.pid) return;
    if (alreadyExited) return;
    if (child.exitCode !== undefined && child.exitCode !== null) return;
    if (child.signalCode !== undefined && child.signalCode !== null) return;
    const pid = Number(child.pid);
    if (!Number.isFinite(pid) || pid <= 0) return;
    try {
      this.killProcess(pid);
    } catch (_) {
      // Process may already have exited.
    }
    const deadline = Date.now() + this.helperCancelWaitMs;
    while (Date.now() < deadline) {
      if (alreadyExited) return;
      if (child.exitCode !== undefined && child.exitCode !== null) return;
      if (child.signalCode !== undefined && child.signalCode !== null) return;
      let alive = false;
      try {
        alive = Boolean(this.isProcessAlive(pid));
      } catch (_) {
        alive = false;
      }
      if (!alive) return;
      await new Promise((resolve) => setTimeout(resolve, this.helperCancelPollMs));
    }
  }

  _watchNsisChild(child) {
    if (!child || typeof child.once !== 'function') return;
    let handled = false;
    const onLaunchError = (err) => {
      if (handled) return;
      handled = true;
      const message = `无法启动安装向导: ${errorMessageOf(err, '未知错误')}`;
      this._setState({
        state: UPDATE_STATES.ERROR,
        sha256Verified: true,
        installerLaunched: false,
        error: message,
      });
    };
    const onExit = (code, signal) => {
      if (handled) return;
      if (this._state.state !== UPDATE_STATES.INSTALLING) return;
      if (typeof this.isQuitting === 'function' && this.isQuitting()) return;
      const cancelled = (typeof signal === 'string' && signal.length > 0)
        || (typeof code === 'number' && code !== 0);
      if (!cancelled) return;
      handled = true;
      this._setState({
        state: UPDATE_STATES.READY,
        sha256Verified: true,
        installerLaunched: false,
        error: '',
      });
    };
    child.once('error', onLaunchError);
    child.once('exit', (code, signal) => onExit(code, signal));
    child.once('close', (code, signal) => onExit(code, signal));
  }

  openUpdatePackageDir() {
    const targetPath = this._state.cachedPath || path.join(this.userDataDir, 'updates', this.targetKey);
    try {
      if (this._state.cachedPath && fs.existsSync(this._state.cachedPath)) {
        if (this.shell && typeof this.shell.showItemInFolder === 'function') {
          this.shell.showItemInFolder(this._state.cachedPath);
          return { ok: true, path: this._state.cachedPath };
        }
      }
      if (this.shell && typeof this.shell.openPath === 'function') {
        const dir = this._state.cachedPath ? path.dirname(this._state.cachedPath) : targetPath;
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch (_) {
          // Ignore mkdir failure; openPath reports the error through its promise
        }
        const openPromise = this.shell.openPath(dir);
        if (openPromise && typeof openPromise.catch === 'function') {
          openPromise.catch(() => {});
        }
        return { ok: true, path: dir };
      }
      if (this.shell && typeof this.shell.showItemInFolder === 'function') {
        this.shell.showItemInFolder(path.dirname(targetPath));
        return { ok: true, path: path.dirname(targetPath) };
      }
    } catch (_) {
      return { ok: false, path: targetPath };
    }
    return { ok: false, path: targetPath };
  }
}

module.exports = {
  UpdateManager,
  UPDATE_STATES,
  TARGET_KEYS,
  UPDATER_TEMP_PREFIX,
  DEFAULT_MAX_EXTRACT_BYTES,
  displayVersionOf,
  withNoAsar,
  copyUpdaterHostRuntime,
  createCurrentVersion,
  cleanupStaleUpdaterDirs,
  readLastApplyResult,
  lastApplyResultPath,
};
