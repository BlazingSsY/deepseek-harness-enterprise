'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 30000;
const PROGRESS_THROTTLE_MS = 200;
const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function normalizeHostname(hostname) {
  if (typeof hostname !== 'string') return '';
  let value = hostname.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  while (value.endsWith('.')) {
    value = value.slice(0, -1);
  }
  return value;
}

function isLoopbackHostname(hostname) {
  const normalized = normalizeHostname(hostname);
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function resolveTransport(baseUrl) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch (_) {
    throw new Error(`无效的企业服务器地址: ${baseUrl}`);
  }
  if (parsed.protocol === 'https:') {
    return { parsed, isHttps: true, transport: https };
  }
  if (parsed.protocol === 'http:') {
    if (!isLoopbackHostname(parsed.hostname)) {
      throw new Error('安全策略要求必须使用 https:// 连接企业更新服务器（禁止明文 http://）');
    }
    return { parsed, isHttps: false, transport: http };
  }
  throw new Error(`不支持的服务器协议: ${parsed.protocol}`);
}

function buildTransportOptions(targetUrl, isHttps, caPem) {
  const options = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: `${targetUrl.pathname}${targetUrl.search}`,
  };
  if (isHttps) {
    options.rejectUnauthorized = true;
    if (caPem) {
      options.ca = caPem;
    }
  }
  return options;
}

function sanitizeFilename(filename) {
  const raw = typeof filename === 'string' ? filename.trim() : '';
  if (!raw) {
    throw new Error('更新包文件名无效');
  }
  const base = path.basename(raw.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..' || /[\u0000-\u001f\u007f]/.test(base)) {
    throw new Error('更新包文件名包含非法字符');
  }
  if (base.includes('/') || base.includes('\\')) {
    throw new Error('更新包文件名包含路径分隔符');
  }
  return base;
}

function getTargetCacheDir(userDataDir, targetKey) {
  if (!userDataDir) {
    throw new Error('缺少用户数据目录，无法定位更新缓存');
  }
  return path.join(userDataDir, 'updates', targetKey);
}

function assertValidArtifactId(value) {
  if (typeof value !== 'string' || !ARTIFACT_ID_PATTERN.test(value)) {
    throw new Error('更新制品标识无效或包含非法字符');
  }
  return value;
}

function resolveCachePaths({ userDataDir, targetKey, artifactId, filename }) {
  const safeArtifactId = assertValidArtifactId(artifactId);
  const safeFilename = sanitizeFilename(filename);
  const cacheDir = getTargetCacheDir(userDataDir, targetKey);
  const filePath = path.join(cacheDir, `${safeArtifactId}-${safeFilename}`);
  return {
    cacheDir,
    filePath,
    metaPath: `${filePath}.meta.json`,
    partPath: `${filePath}.part`,
  };
}

function lstatSafe(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (_) {
    return null;
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function resolveArtifactDownloadUrl(artifact, resolvedTransport) {
  const baseOrigin = resolvedTransport.parsed.origin;
  const rawPath = typeof artifact.downloadPath === 'string' && artifact.downloadPath.trim()
    ? artifact.downloadPath.trim()
    : `/updates/artifacts/${encodeURIComponent(artifact.artifactId)}/download`;
  if (
    !rawPath.startsWith('/')
    || rawPath.startsWith('//')
    || rawPath.includes('//')
    || rawPath.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(rawPath)
  ) {
    const err = new Error('更新包下载地址不合法（必须为同源绝对路径）');
    err.code = 'invalid_download_path';
    throw err;
  }
  let targetUrl;
  try {
    targetUrl = new URL(rawPath, baseOrigin);
  } catch (_) {
    const err = new Error('更新包下载地址格式无效');
    err.code = 'invalid_download_path';
    throw err;
  }
  if (targetUrl.origin !== baseOrigin || targetUrl.protocol !== resolvedTransport.parsed.protocol) {
    const err = new Error('更新包下载地址来源校验失败（禁止跨域下载）');
    err.code = 'invalid_download_path';
    throw err;
  }
  return targetUrl;
}

function normalizeExpectedSha256(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

function extractServerErrorMessage(statusCode, rawText) {
  let detail = '';
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      const errObj = parsed && typeof parsed.error === 'object' ? parsed.error : null;
      detail =
        (errObj && typeof errObj.message === 'string' && errObj.message)
        || (parsed && typeof parsed.message === 'string' && parsed.message)
        || (typeof parsed.error === 'string' && parsed.error)
        || '';
      if (!detail && errObj && typeof errObj.code === 'string' && errObj.code) {
        detail = errObj.code;
      }
    } catch (_) {
      detail = rawText.trim().slice(0, 200);
    }
  }
  if (detail) return detail;
  if (statusCode === 401) return '客户端接入密钥无效，请联系管理员更新客户端配置';
  if (statusCode === 404) return '未找到可用的更新制品';
  return `更新服务请求失败 (HTTP ${statusCode})`;
}

function checkForUpdate({
  serverUrl,
  clientKey,
  caPem,
  targetKey,
  appVersion,
  revision = 0,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    let resolved;
    try {
      resolved = resolveTransport(serverUrl);
    } catch (err) {
      reject(err);
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL('/updates/check', resolved.parsed.origin);
      targetUrl.searchParams.set('targetKey', String(targetKey || ''));
      targetUrl.searchParams.set('appVersion', String(appVersion || ''));
      const revisionNumber = Number.isFinite(Number(revision)) ? Math.max(0, Math.floor(Number(revision))) : 0;
      targetUrl.searchParams.set('revision', String(revisionNumber));
    } catch (err) {
      reject(err);
      return;
    }

    const options = buildTransportOptions(targetUrl, resolved.isHttps, caPem);
    options.method = 'GET';
    options.timeout = timeoutMs;
    options.headers = {
      Accept: 'application/json',
      'X-Dsh-Client-Key': typeof clientKey === 'string' ? clientKey : '',
    };

    const req = resolved.transport.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const statusCode = res.statusCode || 0;
        if (statusCode < 200 || statusCode >= 300) {
          const error = new Error(extractServerErrorMessage(statusCode, rawText));
          error.status = statusCode;
          reject(error);
          return;
        }
        try {
          const parsed = rawText.trim() ? JSON.parse(rawText) : null;
          if (!parsed || typeof parsed !== 'object') {
            reject(new Error('更新检查响应格式无效'));
            return;
          }
          resolve(parsed);
        } catch (_) {
          reject(new Error('更新检查响应不是有效的 JSON'));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('检查更新超时，请检查企业内网连接'));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

async function verifyCachedArtifact({ userDataDir, targetKey, artifactId, filename, expectedSha256 }) {
  const expected = normalizeExpectedSha256(expectedSha256);
  if (!expected) return { valid: false, paths: null };
  let paths;
  try {
    paths = resolveCachePaths({ userDataDir, targetKey, artifactId, filename });
  } catch (_) {
    return { valid: false, paths: null };
  }
  const cachedStat = lstatSafe(paths.filePath);
  if (!cachedStat) {
    return { valid: false, paths };
  }
  if (cachedStat.isSymbolicLink() || !cachedStat.isFile()) {
    return { valid: false, paths, rejected: 'not_regular_file' };
  }
  try {
    const actual = await sha256File(paths.filePath);
    if (actual !== expected) {
      return { valid: false, paths, actualSha256: actual };
    }
    return { valid: true, paths, actualSha256: actual };
  } catch (_) {
    return { valid: false, paths };
  }
}

function removeFileSafe(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch (_) {
    // Best-effort cleanup
  }
}

function cleanupOldCache(cacheDir, keepPrefix) {
  let entries;
  try {
    entries = fs.readdirSync(cacheDir);
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith(keepPrefix)) continue;
    try {
      fs.rmSync(path.join(cacheDir, entry), { recursive: true, force: true });
    } catch (_) {
      // Best-effort cleanup of stale artifacts
    }
  }
}

function writeMetaFile(metaPath, meta) {
  const tmpPath = `${metaPath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), 'utf8');
    try {
      fs.renameSync(tmpPath, metaPath);
    } catch (_) {
      removeFileSafe(metaPath);
      fs.renameSync(tmpPath, metaPath);
    }
  } catch (_) {
    removeFileSafe(tmpPath);
  }
}

function downloadArtifact({
  serverUrl,
  clientKey,
  caPem,
  targetKey,
  artifact,
  userDataDir,
  displayVersion = '',
  onProgress = null,
  onVerifying = null,
  signal = null,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    let paths;
    let expectedSha;
    try {
      if (!artifact || typeof artifact !== 'object') {
        throw new Error('缺少更新制品信息');
      }
      assertValidArtifactId(artifact.artifactId);
      expectedSha = normalizeExpectedSha256(artifact.sha256);
      if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        throw new Error('更新制品 SHA-256 摘要无效');
      }
      paths = resolveCachePaths({
        userDataDir,
        targetKey,
        artifactId: artifact.artifactId,
        filename: artifact.filename,
      });
    } catch (err) {
      reject(err);
      return;
    }

    const totalBytes = Number.isFinite(Number(artifact.sizeBytes)) && Number(artifact.sizeBytes) > 0
      ? Math.floor(Number(artifact.sizeBytes))
      : 0;

    let settled = false;
    let activeReq = null;
    let activeWriteStream = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', handleAbort);
      }
      if (err) {
        if (activeWriteStream) {
          try {
            activeWriteStream.destroy();
          } catch (_) {
            // Ignore stream teardown errors
          }
        }
        removeFileSafe(paths.partPath);
        reject(err);
        return;
      }
      resolve(value);
    };

    const handleAbort = () => {
      const err = new Error('已取消下载');
      err.name = 'AbortError';
      err.code = 'aborted';
      if (activeReq) {
        try {
          activeReq.destroy(err);
        } catch (_) {
          // Ignore request destroy errors
        }
      }
      finish(err);
    };

    if (signal && signal.aborted) {
      handleAbort();
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    // Step 1: reuse an already validated local cache when possible (no network request).
    verifyCachedArtifact({
      userDataDir,
      targetKey,
      artifactId: artifact.artifactId,
      filename: artifact.filename,
      expectedSha256: expectedSha,
    })
      .then((cacheCheck) => {
        if (settled) return;
        if (cacheCheck.valid && cacheCheck.paths) {
          const cachedFileStat = lstatSafe(cacheCheck.paths.filePath);
          const cachedSize = cachedFileStat && cachedFileStat.isFile()
            ? cachedFileStat.size
            : totalBytes;
          if (onProgress) {
            onProgress({
              receivedBytes: cachedSize,
              totalBytes: totalBytes || cachedSize,
              percent: 100,
            });
          }
          const meta = {
            artifactId: artifact.artifactId,
            targetKey,
            filename: path.basename(cacheCheck.paths.filePath).slice(`${artifact.artifactId}-`.length),
            displayVersion,
            sha256: expectedSha,
            sizeBytes: cachedSize,
            reused: true,
            downloadedAt: Date.now(),
          };
          writeMetaFile(cacheCheck.paths.metaPath, meta);
          finish(null, {
            cachedPath: cacheCheck.paths.filePath,
            metaPath: cacheCheck.paths.metaPath,
            sha256: expectedSha,
            sizeBytes: cachedSize,
            reused: true,
            verified: true,
          });
          return;
        }

        // Step 2: stream the artifact into `<cachedPath>.part` while hashing.
        let resolvedTransport;
        try {
          resolvedTransport = resolveTransport(serverUrl);
          fs.mkdirSync(paths.cacheDir, { recursive: true });
          removeFileSafe(paths.partPath);
          if (cacheCheck.paths && lstatSafe(cacheCheck.paths.filePath)) {
            removeFileSafe(cacheCheck.paths.filePath);
            removeFileSafe(cacheCheck.paths.metaPath);
          }
        } catch (err) {
          finish(err);
          return;
        }

        let targetUrl;
        try {
          targetUrl = resolveArtifactDownloadUrl(artifact, resolvedTransport);
        } catch (err) {
          finish(err);
          return;
        }

        const options = buildTransportOptions(targetUrl, resolvedTransport.isHttps, caPem);
        options.method = 'GET';
        options.timeout = timeoutMs;
        options.headers = {
          Accept: 'application/octet-stream',
          'X-Dsh-Client-Key': typeof clientKey === 'string' ? clientKey : '',
        };

        const hash = crypto.createHash('sha256');
        let receivedBytes = 0;
        let responseDone = false;
        let lastProgressPercent = -1;
        let lastProgressAt = 0;
        const emitProgress = (received) => {
          if (!onProgress) return;
          const percent = totalBytes > 0
            ? Math.min(100, Math.floor((received / totalBytes) * 100))
            : 0;
          const now = Date.now();
          const percentChanged = percent !== lastProgressPercent;
          const intervalElapsed = now - lastProgressAt >= PROGRESS_THROTTLE_MS;
          if (!percentChanged && !intervalElapsed) return;
          lastProgressPercent = percent;
          lastProgressAt = now;
          onProgress({
            receivedBytes: received,
            totalBytes,
            percent,
          });
        };

        const req = resolvedTransport.transport.request(options, (res) => {
          activeReq = req;
          const statusCode = res.statusCode || 0;
          if (statusCode < 200 || statusCode >= 300) {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
              const err = new Error(
                extractServerErrorMessage(statusCode, Buffer.concat(chunks).toString('utf8')),
              );
              err.status = statusCode;
              finish(err);
            });
            res.on('error', (err) => finish(err));
            return;
          }

          if (lstatSafe(paths.partPath)) {
            const err = new Error('下载临时文件路径已被占用，已拒绝跟随写入');
            err.code = 'unsafe_part_path';
            finish(err);
            return;
          }
          const writeStream = fs.createWriteStream(paths.partPath, { flags: 'wx' });
          activeWriteStream = writeStream;
          writeStream.on('error', (err) => finish(err));

          res.on('data', (chunk) => {
            if (settled) return;
            hash.update(chunk);
            receivedBytes += chunk.length;
            const canContinue = writeStream.write(chunk);
            if (!canContinue) {
              res.pause();
              writeStream.once('drain', () => res.resume());
            }
            emitProgress(receivedBytes);
          });

          res.on('aborted', () => {
            const err = new Error('下载连接已中断，请重试');
            err.code = 'network_aborted';
            finish(err);
          });

          res.on('error', (err) => finish(err));

          res.on('end', () => {
            responseDone = true;
            writeStream.end(() => {
              if (settled) return;
              const actualSha = hash.digest('hex');
              if (onVerifying) {
                try {
                  onVerifying({ receivedBytes, totalBytes, sha256: actualSha });
                } catch (_) {
                  // Ignore verifying callback errors
                }
              }
              if (totalBytes > 0 && receivedBytes !== totalBytes) {
                const err = new Error(
                  `更新包大小校验失败（预期 ${totalBytes} 字节，实际 ${receivedBytes} 字节）`,
                );
                err.code = 'size_mismatch';
                finish(err);
                return;
              }
              if (actualSha !== expectedSha) {
                const err = new Error('安装包完整性校验失败（SHA-256 不匹配）');
                err.code = 'checksum_mismatch';
                finish(err);
                return;
              }
              try {
                const existingFinal = lstatSafe(paths.filePath);
                if (existingFinal) {
                  if (existingFinal.isDirectory()) {
                    const dirErr = new Error('更新缓存目标路径被目录占用');
                    dirErr.code = 'unsafe_cache_path';
                    throw dirErr;
                  }
                  removeFileSafe(paths.filePath);
                }
                fs.renameSync(paths.partPath, paths.filePath);
                const meta = {
                  artifactId: artifact.artifactId,
                  targetKey,
                  filename: path.basename(paths.filePath).slice(`${artifact.artifactId}-`.length),
                  displayVersion,
                  sha256: actualSha,
                  sizeBytes: receivedBytes,
                  reused: false,
                  downloadedAt: Date.now(),
                };
                writeMetaFile(paths.metaPath, meta);
                cleanupOldCache(paths.cacheDir, `${artifact.artifactId}-`);
                finish(null, {
                  cachedPath: paths.filePath,
                  metaPath: paths.metaPath,
                  sha256: actualSha,
                  sizeBytes: receivedBytes,
                  reused: false,
                  verified: true,
                });
              } catch (err) {
                finish(err);
              }
            });
          });
        });
        activeReq = req;

        req.on('timeout', () => {
          req.destroy(new Error('下载更新包超时，请检查企业内网连接'));
        });
        req.on('error', (err) => {
          if (!responseDone || !settled) {
            finish(err);
          }
        });
        req.end();
      })
      .catch((err) => finish(err));
  });
}

module.exports = {
  checkForUpdate,
  downloadArtifact,
  sha256File,
  verifyCachedArtifact,
  resolveCachePaths,
  getTargetCacheDir,
  sanitizeFilename,
  lstatSafe,
  assertValidArtifactId,
  resolveArtifactDownloadUrl,
  isLoopbackHostname,
  normalizeHostname,
  cleanupOldCache,
};
