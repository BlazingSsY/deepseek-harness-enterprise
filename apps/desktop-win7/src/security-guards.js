'use strict';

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

/**
 * Verify that a privileged win7:* IPC invocation originates strictly from
 * the built-in local login page main frame (rejecting remote pages & subframes).
 * @param {{ senderFrame?: { url?: string } } | null | undefined} event
 * @param {string} loginFileUrl
 * @returns {boolean}
 */
function isTrustedLoginIpcEvent(event, loginFileUrl) {
  if (!event || !event.senderFrame || typeof event.senderFrame.url !== 'string') {
    return false;
  }
  return Boolean(loginFileUrl) && event.senderFrame.url === loginFileUrl;
}

module.exports = {
  isAllowedNavigationUrl,
  isTrustedLoginIpcEvent,
};
