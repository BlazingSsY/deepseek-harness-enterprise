'use strict';

function normalizeComparableUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value);
    let pathname = parsed.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch (_) {
      // Keep raw pathname when percent-encoding is malformed.
    }
    return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return value.trim();
  }
}

/**
 * Check whether a target navigation/redirect URL is permitted in the main window.
 * Only allows the local login page URL or the configured enterprise server's /app* routes.
 * @param {string} targetUrl
 * @param {{ loginFileUrl: string, serverOrigin: string }} context
 * @returns {boolean}
 */
function isAllowedNavigationUrl(targetUrl, { loginFileUrl, serverOrigin }) {
  if (typeof targetUrl !== 'string' || !targetUrl.trim()) return false;
  if (loginFileUrl && targetUrl === loginFileUrl) return true;

  let parsedTarget;
  let parsedServer;
  try {
    parsedTarget = new URL(targetUrl);
    parsedServer = new URL(serverOrigin);
  } catch (_) {
    return false;
  }

  if (parsedTarget.origin !== parsedServer.origin) return false;
  return parsedTarget.pathname === '/app' || parsedTarget.pathname.startsWith('/app/');
}

function isTrustedLocalFileUrl(candidateUrl, expectedFileUrl) {
  if (typeof candidateUrl !== 'string' || !candidateUrl.trim()) return false;
  if (typeof expectedFileUrl !== 'string' || !expectedFileUrl.trim()) return false;
  if (candidateUrl === expectedFileUrl) return true;
  const candidateNormalized = normalizeComparableUrl(candidateUrl);
  const expectedNormalized = normalizeComparableUrl(expectedFileUrl);
  return Boolean(candidateNormalized) && candidateNormalized === expectedNormalized;
}

/**
 * Verify that a privileged win7:* IPC invocation originates strictly from
 * the built-in local login page main frame (rejecting remote pages & subframes).
 * @param {{ senderFrame?: { url?: string, parent?: unknown } } | null | undefined} event
 * @param {string} loginFileUrl
 * @returns {boolean}
 */
function isTrustedLoginIpcEvent(event, loginFileUrl) {
  if (!event || !event.senderFrame || typeof event.senderFrame.url !== 'string') {
    return false;
  }
  const frame = event.senderFrame;
  if (frame.parent !== null && frame.parent !== undefined) {
    return false;
  }
  return isTrustedLocalFileUrl(frame.url, loginFileUrl);
}

/**
 * Produce a renderer-safe updater snapshot without host-local absolute paths
 * (cachedPath, lastApplyResult.execDir, etc.). Remote /app pages must never
 * be able to read local filesystem paths through updater IPC/state events.
 * @param {object | null | undefined} snapshot
 * @returns {object | null}
 */
function maskLocalPaths(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\\\\[^\\\s"'<>|/:*?]+(?:\\(?:[^\\/:*?"<>|\r\n]+?\\)*[^\\\s"'<>|/:*?]+)?/g, '<path>')
    .replace(/[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+?\\)*[^\\\s"'<>|/:*?]+/g, '<path>');
}

function toRendererSafeLastApplyResult(result) {
  if (!result || typeof result !== 'object') return null;
  return {
    ok: Boolean(result.ok),
    phase: typeof result.phase === 'string' ? result.phase : '',
    rolledBack: Boolean(result.rolledBack),
    partialRollback: Boolean(result.partialRollback),
    oldDirectoryUntouched: Boolean(result.oldDirectoryUntouched),
    version: typeof result.version === 'string' ? maskLocalPaths(result.version) : '',
    error: typeof result.error === 'string' ? maskLocalPaths(result.error) : '',
  };
}

function toRendererUpdaterSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const currentVersion = snapshot.currentVersion && typeof snapshot.currentVersion === 'object'
    ? Object.assign({}, snapshot.currentVersion)
    : null;
  const progress = snapshot.progress && typeof snapshot.progress === 'object'
    ? Object.assign({}, snapshot.progress)
    : { receivedBytes: 0, totalBytes: 0, percent: 0 };
  let release = null;
  if (snapshot.release && typeof snapshot.release === 'object') {
    release = Object.assign({}, snapshot.release);
    if (release.artifact && typeof release.artifact === 'object') {
      release.artifact = Object.assign({}, release.artifact);
    }
  }
  return {
    hasCachedPackage: Boolean(snapshot.cachedPath),
    state: typeof snapshot.state === 'string' ? snapshot.state : '',
    targetKey: typeof snapshot.targetKey === 'string' ? snapshot.targetKey : '',
    isPortable: Boolean(snapshot.isPortable),
    currentVersion,
    updateAvailable: Boolean(snapshot.updateAvailable),
    isRollback: Boolean(snapshot.isRollback),
    release,
    progress,
    sha256Verified: Boolean(snapshot.sha256Verified),
    installerLaunched: Boolean(snapshot.installerLaunched),
    error: typeof snapshot.error === 'string' ? maskLocalPaths(snapshot.error) : '',
    lastApplyResult: toRendererSafeLastApplyResult(snapshot.lastApplyResult),
    updatedAt: Number.isFinite(Number(snapshot.updatedAt)) ? Number(snapshot.updatedAt) : 0,
  };
}

module.exports = {
  isAllowedNavigationUrl,
  isTrustedLocalFileUrl,
  isTrustedLoginIpcEvent,
  maskLocalPaths,
  toRendererUpdaterSnapshot,
};
