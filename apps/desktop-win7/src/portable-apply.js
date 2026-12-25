'use strict';

// Disable Electron's ASAR fs interception so exclusive-open checks on resources/app.asar
// operate on the real on-disk file even when launched with ELECTRON_RUN_AS_NODE=1.
process.noAsar = true;

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const PRESERVE_LIST = [
  'portable.flag',
  'userData',
  'data',
  'win7-client.config.json',
  'ca.pem',
  '.update-staging',
  '.update-backup',
];

const PRESERVE_SET = new Set(PRESERVE_LIST.map((name) => name.toLowerCase()));

function isPreservedName(name) {
  if (typeof name !== 'string') return false;
  return PRESERVE_SET.has(name.toLowerCase());
}

function hasEntryCaseInsensitive(dir, name) {
  const target = String(name).toLowerCase();
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (_) {
    return false;
  }
  for (const entry of entries) {
    if (entry.toLowerCase() === target) return true;
  }
  return false;
}

function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isFinite(num) || num <= 0 || Math.floor(num) !== num) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function canOpenExclusively(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r+');
    fs.closeSync(fd);
    fd = null;
    return true;
  } catch (_) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_e) {
        // Ignore close errors
      }
    }
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRelease({
  execDir,
  exeName,
  pid,
  timeoutMs = 30000,
  pollIntervalMs = 200,
  hooks = {},
}) {
  const now = typeof hooks.now === 'function' ? hooks.now : Date.now;
  const checkAlive = typeof hooks.isProcessAlive === 'function' ? hooks.isProcessAlive : isProcessAlive;
  const checkOpenable = typeof hooks.canOpenExclusively === 'function'
    ? hooks.canOpenExclusively
    : canOpenExclusively;
  const sleepImpl = typeof hooks.sleep === 'function' ? hooks.sleep : sleep;
  const startedAt = now();
  const unlockTargets = [
    path.join(execDir, exeName),
    path.join(execDir, 'resources', 'app.asar'),
  ];

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const processExited = !checkAlive(pid);
    if (processExited) {
      let allOpenable = true;
      for (const target of unlockTargets) {
        if (!checkOpenable(target)) {
          allOpenable = false;
          break;
        }
      }
      if (allOpenable) {
        return { ok: true, waitedMs: Math.max(0, now() - startedAt) };
      }
    }
    if (now() - startedAt >= timeoutMs) {
      return {
        ok: false,
        reason: 'timeout',
        message: `等待旧版本退出并释放文件锁超时（${timeoutMs}ms），旧版本目录未做任何修改`,
        waitedMs: Math.max(0, now() - startedAt),
      };
    }
    await sleepImpl(pollIntervalMs);
  }
}

function buildCleanLaunchEnv(baseEnv = process.env) {
  const env = Object.assign({}, baseEnv);
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function writeApplyResult(resultPath, payload) {
  try {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    const tmpPath = `${resultPath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    try {
      fs.renameSync(tmpPath, resultPath);
    } catch (_) {
      try {
        fs.rmSync(resultPath, { force: true });
      } catch (_e) {
        // Ignore remove errors
      }
      fs.renameSync(tmpPath, resultPath);
    }
    return true;
  } catch (_) {
    return false;
  }
}

function resolveLaunchVerifyMs(hooks, explicit) {
  const raw = explicit !== undefined
    ? explicit
    : (hooks && hooks.launchVerifyMs !== undefined ? hooks.launchVerifyMs : undefined);
  const num = Number(raw);
  if (raw !== undefined && Number.isFinite(num) && num >= 0) {
    return num;
  }
  return 400;
}

function spawnAndConfirmExecutable(exePath, { cwd, hooks = {}, baseEnv = process.env, launchVerifyMs } = {}) {
  return new Promise((resolve) => {
    if (!exePath || !fs.existsSync(exePath)) {
      resolve({
        ok: false,
        failure: {
          code: 'ENOENT',
          message: `可执行文件不存在: ${exePath}`,
        },
      });
      return;
    }
    const verifyMs = resolveLaunchVerifyMs(hooks, launchVerifyMs);
    const spawnImpl = typeof hooks.spawn === 'function' ? hooks.spawn : childProcess.spawn;
    let child;
    try {
      child = spawnImpl(exePath, [], {
        detached: true,
        stdio: 'ignore',
        cwd: cwd || path.dirname(exePath),
        env: buildCleanLaunchEnv(baseEnv),
      });
    } catch (err) {
      resolve({
        ok: false,
        failure: {
          code: err && err.code ? err.code : 'SPAWN_FAILED',
          message: err && err.message ? err.message : String(err),
        },
      });
      return;
    }
    const bindOnce = child && (typeof child.once === 'function'
      ? child.once.bind(child)
      : (typeof child.on === 'function' ? child.on.bind(child) : null));
    if (!bindOnce) {
      if (child && typeof child.unref === 'function') {
        try {
          child.unref();
        } catch (_) {
          // Ignore unref errors
        }
      }
      resolve({ ok: true, failure: null });
      return;
    }

    let settled = false;
    let timer = null;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (child && typeof child.unref === 'function') {
        try {
          child.unref();
        } catch (_) {
          // Ignore unref errors
        }
      }
      resolve(result);
    };

    bindOnce('error', (err) => {
      settle({
        ok: false,
        failure: {
          code: err && err.code ? err.code : 'LAUNCH_ERROR',
          message: err && err.message ? err.message : String(err),
          error: err,
        },
      });
    });
    bindOnce('exit', (code, signal) => {
      if (typeof signal === 'string' && signal.length > 0) {
        settle({
          ok: false,
          failure: {
            code: 'SIGNAL',
            signal,
            message: `进程被信号 ${signal} 终止`,
          },
        });
        return;
      }
      if (typeof code === 'number' && code !== 0) {
        settle({
          ok: false,
          failure: {
            code,
            exitCode: code,
            message: `进程异常退出（退出码 ${code}）`,
          },
        });
        return;
      }
      settle({ ok: true, failure: null });
    });

    if (verifyMs > 0) {
      timer = setTimeout(() => settle({ ok: true, failure: null }), verifyMs);
    } else {
      settle({ ok: true, failure: null });
    }
  });
}

async function launchExecutable(exePath, { cwd, hooks = {}, baseEnv = process.env, launchVerifyMs } = {}) {
  const result = await spawnAndConfirmExecutable(exePath, { cwd, hooks, baseEnv, launchVerifyMs });
  return result.ok;
}

function describeLaunchFailure(failure) {
  if (!failure) return '';
  const parts = [];
  if (failure.code !== undefined && failure.code !== null && failure.code !== '' && failure.code !== 'LAUNCH_ERROR') {
    parts.push(String(failure.code));
  }
  if (failure.message) parts.push(String(failure.message));
  if (parts.length === 0) return '';
  return parts.join(': ');
}

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
    return true;
  } catch (_) {
    return false;
  }
}

function cleanupUpdaterTempDir(updaterDir, execDir) {
  if (typeof updaterDir !== 'string' || !updaterDir.trim()) return false;
  const resolvedUpdater = path.resolve(updaterDir);
  const resolvedExec = execDir ? path.resolve(execDir) : '';
  if (resolvedExec) {
    if (resolvedUpdater === resolvedExec) return false;
    if (resolvedExec.startsWith(resolvedUpdater + path.sep)) return false;
  }
  let entries;
  try {
    entries = fs.readdirSync(resolvedUpdater);
  } catch (_) {
    return false;
  }
  let changed = false;
  for (const name of entries) {
    try {
      fs.rmSync(path.join(resolvedUpdater, name), { recursive: true, force: true });
      changed = true;
    } catch (_) {
      // Ignore EBUSY/EPERM for files still held by the running helper host process
    }
  }
  try {
    fs.rmdirSync(resolvedUpdater);
    changed = true;
  } catch (_) {
    // Directory still contains the running updater-host.exe; startup cleanup will remove it later
  }
  return changed;
}

function listNotEmptyDirSafe(dirPath) {
  try {
    return fs.readdirSync(dirPath);
  } catch (_) {
    return [];
  }
}

function defaultResultPath(plan, execDir) {
  if (plan && typeof plan.resultPath === 'string' && plan.resultPath.trim()) {
    return path.resolve(plan.resultPath);
  }
  const userDataDir =
    plan && typeof plan.userDataDir === 'string' && plan.userDataDir.trim()
      ? plan.userDataDir
      : path.join(execDir, 'userData');
  return path.join(userDataDir, 'updates', 'last-apply-result.json');
}

function checkStagingIntegrity(stagingDir, exeName) {
  try {
    if (!fs.existsSync(stagingDir) || !fs.statSync(stagingDir).isDirectory()) {
      return '未找到已解压的更新暂存目录（.update-staging）';
    }
    const stagedExe = path.join(stagingDir, exeName);
    const stagedAsar = path.join(stagingDir, 'resources', 'app.asar');
    let exeOk = false;
    let asarOk = false;
    try {
      exeOk = fs.statSync(stagedExe).isFile();
    } catch (_) {
      exeOk = false;
    }
    try {
      asarOk = fs.statSync(stagedAsar).isFile();
    } catch (_) {
      asarOk = false;
    }
    if (!exeOk || !asarOk) {
      return '更新暂存目录不完整，缺少主程序或核心资源文件（resources/app.asar）';
    }
    return '';
  } catch (_) {
    return '更新暂存目录不完整或无法读取';
  }
}

/**
 * Honestly roll back moved entries, recording every rename success/failure.
 * rolledBack is true only when every new entry was retracted and every old entry restored.
 */
function rollbackMovedEntries({
  movedOld,
  movedNew,
  renameSync,
  backupDir,
  execDir,
  stagingDir,
  cleanupNewOnRetractFailure = true,
}) {
  const failedRetractEntries = [];
  const failedRestoreEntries = [];
  let retractedNewEntries = 0;
  let restoredOldEntries = 0;

  for (let i = movedNew.length - 1; i >= 0; i -= 1) {
    const name = movedNew[i];
    try {
      renameSync(path.join(execDir, name), path.join(stagingDir, name));
      retractedNewEntries += 1;
    } catch (_) {
      failedRetractEntries.push(name);
      if (cleanupNewOnRetractFailure) {
        try {
          fs.rmSync(path.join(execDir, name), { recursive: true, force: true });
        } catch (_e) {
          // Best-effort cleanup; failure is already recorded above.
        }
      }
    }
  }

  for (let i = movedOld.length - 1; i >= 0; i -= 1) {
    const name = movedOld[i];
    try {
      renameSync(path.join(backupDir, name), path.join(execDir, name));
      restoredOldEntries += 1;
    } catch (_) {
      failedRestoreEntries.push(name);
    }
  }

  const rolledBack = failedRestoreEntries.length === 0 && failedRetractEntries.length === 0;
  return {
    rolledBack,
    partialRollback: !rolledBack,
    restoredOldEntries,
    retractedNewEntries,
    failedRestoreEntries,
    failedRetractEntries,
  };
}

async function applyPlan(plan, hooks = {}) {
  if (!plan || typeof plan !== 'object') {
    throw new Error('更新替换计划无效');
  }
  if (typeof plan.execDir !== 'string' || !plan.execDir.trim()) {
    throw new Error('更新替换计划缺少 execDir');
  }
  if (typeof plan.exeName !== 'string' || !plan.exeName.trim()) {
    throw new Error('更新替换计划缺少 exeName');
  }

  const execDir = path.resolve(plan.execDir);
  const exeName = plan.exeName;
  const stagingDir = plan.stagingDir
    ? path.resolve(plan.stagingDir)
    : path.join(execDir, '.update-staging');
  const backupDir = plan.backupDir
    ? path.resolve(plan.backupDir)
    : path.join(execDir, '.update-backup');
  const cancelPath = typeof plan.cancelPath === 'string' && plan.cancelPath.trim()
    ? path.resolve(plan.cancelPath)
    : '';
  const resultPath = defaultResultPath(plan, execDir);
  const mkdirSync = typeof hooks.mkdirSync === 'function' ? hooks.mkdirSync : fs.mkdirSync;
  const readdirSync = typeof hooks.readdirSync === 'function' ? hooks.readdirSync : fs.readdirSync;
  const renameSync = typeof hooks.renameSync === 'function' ? hooks.renameSync : fs.renameSync;
  const timeoutMs = Number.isFinite(Number(plan.timeoutMs)) ? Number(plan.timeoutMs) : 30000;
  const pollIntervalMs = Number.isFinite(Number(plan.pollIntervalMs))
    ? Number(plan.pollIntervalMs)
    : 200;
  const shouldLaunch = plan.launch !== false;
  const checkProcessAlive = typeof hooks.isProcessAlive === 'function' ? hooks.isProcessAlive : isProcessAlive;
  const launchVerifyMs = resolveLaunchVerifyMs(hooks, plan.launchVerifyMs);

  const writeResult = (payload) => {
    const record = Object.assign(
      {
        execDir,
        exeName,
        version: plan.version || '',
        artifactId: plan.artifactId || '',
        timestamp: Date.now(),
      },
      payload,
    );
    writeApplyResult(resultPath, record);
    return record;
  };

  const isCancelled = () => Boolean(cancelPath) && fs.existsSync(cancelPath);

  const relaunchOldIfNeeded = async () => {
    if (!shouldLaunch) return false;
    if (checkProcessAlive(plan.pid)) return false;
    return launchExecutable(path.join(execDir, exeName), {
      cwd: execDir,
      hooks,
      launchVerifyMs,
    });
  };

  const finishOldDirectoryUntouchedFailure = async ({ phase, error, phaseName }) => {
    const oldRelaunched = await relaunchOldIfNeeded();
    writeResult({
      ok: false,
      phase: phaseName || phase,
      error,
      rolledBack: false,
      partialRollback: false,
      oldDirectoryUntouched: true,
      oldRelaunched,
    });
    return {
      ok: false,
      phase: phaseName || phase,
      rolledBack: false,
      error,
      oldDirectoryUntouched: true,
      oldRelaunched,
    };
  };

  if (!fs.existsSync(execDir) || !fs.statSync(execDir).isDirectory()) {
    const error = '安装目录不存在，无法执行本地替换';
    writeResult({ ok: false, phase: 'prepare', error, rolledBack: false, oldDirectoryUntouched: true, oldRelaunched: false });
    return { ok: false, phase: 'prepare', rolledBack: false, error, oldRelaunched: false };
  }

  if (isCancelled()) {
    const error = '检测到更新取消标志，已放弃本次本地替换';
    writeResult({
      ok: false,
      phase: 'cancelled',
      error,
      rolledBack: false,
      partialRollback: false,
      oldDirectoryUntouched: true,
      oldRelaunched: false,
    });
    return {
      ok: false,
      phase: 'cancelled',
      rolledBack: false,
      error,
      oldDirectoryUntouched: true,
      oldRelaunched: false,
    };
  }

  const startupStagingError = checkStagingIntegrity(stagingDir, exeName);
  if (startupStagingError) {
    writeResult({
      ok: false,
      phase: 'prepare',
      error: startupStagingError,
      rolledBack: false,
      partialRollback: false,
      oldDirectoryUntouched: true,
      oldRelaunched: false,
    });
    return {
      ok: false,
      phase: 'prepare',
      rolledBack: false,
      error: startupStagingError,
      oldDirectoryUntouched: true,
      oldRelaunched: false,
    };
  }

  if (typeof plan.readyPath === 'string' && plan.readyPath.trim()) {
    try {
      const readyFull = path.resolve(plan.readyPath);
      fs.mkdirSync(path.dirname(readyFull), { recursive: true });
      const readyTmp = `${readyFull}.tmp-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(readyTmp, JSON.stringify({ pid: process.pid, readyAt: Date.now() }, null, 2), 'utf8');
      try {
        fs.renameSync(readyTmp, readyFull);
      } catch (_) {
        try {
          fs.rmSync(readyFull, { force: true });
        } catch (_e) {
          // Ignore remove errors
        }
        fs.renameSync(readyTmp, readyFull);
      }
    } catch (_) {
      // Handshake write failures are reported by the waiting main process timeout
    }
  }

  const waitResult = await waitForRelease({
    execDir,
    exeName,
    pid: plan.pid,
    timeoutMs,
    pollIntervalMs,
    hooks,
  });
  if (!waitResult.ok) {
    let relaunched = false;
    if (shouldLaunch && !checkProcessAlive(plan.pid)) {
      relaunched = await launchExecutable(path.join(execDir, exeName), {
        cwd: execDir,
        hooks,
        launchVerifyMs,
      });
    }
    writeResult({
      ok: false,
      phase: 'wait',
      error: waitResult.message,
      rolledBack: false,
      partialRollback: false,
      oldDirectoryUntouched: true,
      waitedMs: waitResult.waitedMs,
      oldRelaunched: relaunched,
    });
    return {
      ok: false,
      phase: 'wait',
      rolledBack: false,
      error: waitResult.message,
      oldDirectoryUntouched: true,
      relaunched,
      oldRelaunched: relaunched,
    };
  }

  // Re-check cancellation and staging integrity right before Phase A touches the install dir.
  if (isCancelled()) {
    return finishOldDirectoryUntouchedFailure({
      phase: 'cancelled',
      error: '进入替换阶段前检测到更新取消标志，已放弃本次本地替换',
    });
  }
  const prePhaseAStagingError = checkStagingIntegrity(stagingDir, exeName);
  if (prePhaseAStagingError) {
    return finishOldDirectoryUntouchedFailure({
      phase: 'prepare',
      error: prePhaseAStagingError,
    });
  }

  // Prepare backup directory (stale backup from an interrupted attempt is discarded).
  try {
    removeDirSafe(backupDir);
    mkdirSync(backupDir, { recursive: true });
  } catch (err) {
    const error = `无法创建旧版本备份目录: ${err && err.message ? err.message : err}`;
    return finishOldDirectoryUntouchedFailure({ phase: 'prepare', error });
  }

  // Phase A: move all non-preserved top-level entries from execDir into .update-backup.
  let oldEntries;
  try {
    oldEntries = readdirSync(execDir)
      .filter((name) => !isPreservedName(name))
      .sort();
  } catch (err) {
    const error = `无法读取安装目录内容: ${err && err.message ? err.message : err}`;
    return finishOldDirectoryUntouchedFailure({ phase: 'A', error });
  }

  const movedOld = [];
  try {
    for (const name of oldEntries) {
      const from = path.join(execDir, name);
      const to = path.join(backupDir, name);
      renameSync(from, to);
      movedOld.push(name);
    }
  } catch (err) {
    const error = `旧版本备份阶段失败: ${err && err.message ? err.message : err}`;
    const rollback = rollbackMovedEntries({
      movedOld,
      movedNew: [],
      renameSync,
      backupDir,
      execDir,
      stagingDir,
    });
    if (rollback.rolledBack && listNotEmptyDirSafe(backupDir).length === 0) {
      removeDirSafe(backupDir);
    }
    const oldRelaunched = await relaunchOldIfNeeded();
    writeResult({
      ok: false,
      phase: 'A',
      error,
      rolledBack: rollback.rolledBack,
      partialRollback: rollback.partialRollback,
      restoredOldEntries: rollback.restoredOldEntries,
      failedRestoreEntries: rollback.failedRestoreEntries,
      failedRetractEntries: rollback.failedRetractEntries,
      restored: movedOld.slice().reverse(),
      oldRelaunched,
    });
    return {
      ok: false,
      phase: 'A',
      rolledBack: rollback.rolledBack,
      partialRollback: rollback.partialRollback,
      error,
      restoredOldEntries: rollback.restoredOldEntries,
      failedRestoreEntries: rollback.failedRestoreEntries,
      failedRetractEntries: rollback.failedRetractEntries,
      oldRelaunched,
    };
  }

  // Phase B: compute and move new entries inside a full rollback protection block.
  const movedNew = [];
  let currentName = '';
  try {
    const stagedEntries = readdirSync(stagingDir).slice().sort();
    const newEntriesToMove = [];
    const originalHasPortableFlag = hasEntryCaseInsensitive(execDir, 'portable.flag');
    for (const name of stagedEntries) {
      if (isPreservedName(name)) {
        if (name.toLowerCase() === 'portable.flag' && !originalHasPortableFlag) {
          newEntriesToMove.push(name);
        }
        continue;
      }
      newEntriesToMove.push(name);
    }

    for (const name of newEntriesToMove) {
      currentName = name;
      const from = path.join(stagingDir, name);
      const to = path.join(execDir, name);
      renameSync(from, to);
      movedNew.push(name);
    }
  } catch (err) {
    const error = `新版本安装阶段失败: ${err && err.message ? err.message : err}`;
    const rollback = rollbackMovedEntries({
      movedOld,
      movedNew,
      renameSync,
      backupDir,
      execDir,
      stagingDir,
    });
    if (rollback.rolledBack && listNotEmptyDirSafe(backupDir).length === 0) {
      removeDirSafe(backupDir);
    }
    const oldRelaunched = await relaunchOldIfNeeded();
    writeResult({
      ok: false,
      phase: 'B',
      error,
      failedEntry: currentName,
      rolledBack: rollback.rolledBack,
      partialRollback: rollback.partialRollback,
      restoredOldEntries: rollback.restoredOldEntries,
      retractedNewEntries: rollback.retractedNewEntries,
      failedRestoreEntries: rollback.failedRestoreEntries,
      failedRetractEntries: rollback.failedRetractEntries,
      oldRelaunched,
    });
    return {
      ok: false,
      phase: 'B',
      rolledBack: rollback.rolledBack,
      partialRollback: rollback.partialRollback,
      error,
      failedEntry: currentName,
      restoredOldEntries: rollback.restoredOldEntries,
      retractedNewEntries: rollback.retractedNewEntries,
      failedRestoreEntries: rollback.failedRestoreEntries,
      failedRetractEntries: rollback.failedRetractEntries,
      oldRelaunched,
    };
  }

  // Phase C: finalize portable marker, launch new version while backups still exist,
  // and only delete old backups after the new executable spawned and survived the confirm window.
  try {
    if (!hasEntryCaseInsensitive(execDir, 'portable.flag')) {
      fs.writeFileSync(path.join(execDir, 'portable.flag'), '', 'utf8');
    }
  } catch (_) {
    // Best-effort marker creation; the new version has already been moved in.
  }

  let launched = false;
  if (shouldLaunch) {
    const launchResult = await spawnAndConfirmExecutable(path.join(execDir, exeName), {
      cwd: execDir,
      hooks,
      launchVerifyMs,
    });
    launched = launchResult.ok;
    if (!launched) {
      const detail = describeLaunchFailure(launchResult.failure);
      const rollback = rollbackMovedEntries({
        movedOld,
        movedNew,
        renameSync,
        backupDir,
        execDir,
        stagingDir,
      });
      if (rollback.rolledBack && listNotEmptyDirSafe(backupDir).length === 0) {
        removeDirSafe(backupDir);
      }
      const oldRelaunched = await relaunchOldIfNeeded();
      const error = rollback.rolledBack
        ? (detail ? `新版本启动失败，已自动回滚至旧版本：${detail}` : '新版本启动失败，已自动回滚至旧版本')
        : `新版本启动失败且自动回滚未完全成功${detail ? `：${detail}` : ''}`;
      writeResult({
        ok: false,
        phase: 'C_launch',
        error,
        rolledBack: rollback.rolledBack,
        partialRollback: rollback.partialRollback,
        restoredOldEntries: rollback.restoredOldEntries,
        retractedNewEntries: rollback.retractedNewEntries,
        failedRestoreEntries: rollback.failedRestoreEntries,
        failedRetractEntries: rollback.failedRetractEntries,
        oldRelaunched,
        launched: false,
        launchError: detail,
      });
      return {
        ok: false,
        phase: 'C_launch',
        error,
        rolledBack: rollback.rolledBack,
        partialRollback: rollback.partialRollback,
        restoredOldEntries: rollback.restoredOldEntries,
        retractedNewEntries: rollback.retractedNewEntries,
        failedRestoreEntries: rollback.failedRestoreEntries,
        failedRetractEntries: rollback.failedRetractEntries,
        oldRelaunched,
        launched: false,
      };
    }
  }

  const backupRemoved = removeDirSafe(backupDir);
  const stagingRemoved = removeDirSafe(stagingDir);
  writeResult({
    ok: true,
    phase: 'C',
    rolledBack: false,
    partialRollback: false,
    backupRemoved,
    stagingRemoved,
    movedEntries: movedNew,
    launched,
  });

  if (launched && plan.updaterDir) {
    cleanupUpdaterTempDir(plan.updaterDir, execDir);
  }
  return { ok: true, phase: 'C', rolledBack: false, partialRollback: false, launched, movedEntries: movedNew };
}

function readPlanFile(planPath) {
  const resolved = path.resolve(planPath);
  const raw = fs.readFileSync(resolved, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('更新替换计划文件格式无效');
  }
  return parsed;
}

async function runCli(argv = process.argv.slice(2)) {
  const planPath = argv[0];
  if (!planPath) {
    console.error('用法: electron-as-node portable-apply.js <apply-plan.json>');
    process.exitCode = 2;
    return null;
  }
  const plan = readPlanFile(planPath);
  const result = await applyPlan(plan);
  process.exitCode = result && result.ok ? 0 : 1;
  return result;
}

if (require.main === module) {
  runCli().catch((err) => {
    const message = err && err.message ? err.message : String(err);
    try {
      const planPath = process.argv[2];
      if (planPath) {
        const plan = readPlanFile(planPath);
        const execDir = path.resolve(plan.execDir || process.cwd());
        const resultPath = defaultResultPath(plan, execDir);
        writeApplyResult(resultPath, {
          ok: false,
          phase: 'fatal',
          error: message,
          rolledBack: false,
          partialRollback: false,
          timestamp: Date.now(),
        });
      }
    } catch (_) {
      // Ignore secondary failure while reporting fatal error
    }
    console.error(`[portable-apply] ${message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  PRESERVE_SET,
  PRESERVE_LIST,
  isPreservedName,
  isProcessAlive,
  canOpenExclusively,
  waitForRelease,
  buildCleanLaunchEnv,
  cleanupUpdaterTempDir,
  writeApplyResult,
  spawnAndConfirmExecutable,
  launchExecutable,
  rollbackMovedEntries,
  checkStagingIntegrity,
  applyPlan,
  readPlanFile,
  runCli,
};
