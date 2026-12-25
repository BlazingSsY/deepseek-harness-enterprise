'use strict';

/**
 * Normalize a cookie domain by stripping only a leading dot (if present).
 * Host-only domains (e.g. `example.com`, `127.0.0.1`, `::1`) are preserved verbatim.
 * @param {unknown} domain
 * @returns {string}
 */
function normalizeCookieDomain(domain) {
  if (typeof domain !== 'string') return '';
  return domain.trim().replace(/^\./, '');
}

/**
 * Build the removal URL for an Electron cookie so `cookies.remove(url, name)` hits
 * the exact domain/path/secure scope of the cookie.
 * @param {{ domain?: string, path?: string, secure?: boolean }} cookie
 * @param {string} [fallbackUrl]
 * @returns {string}
 */
function buildCookieRemovalUrl(cookie, fallbackUrl) {
  const domain = cookie && cookie.domain ? normalizeCookieDomain(String(cookie.domain)) : '';
  if (!domain) return fallbackUrl || '';
  const protocol = cookie && cookie.secure ? 'https:' : 'http:';
  const cookiePath = (cookie && cookie.path) || '/';
  let host = domain;
  if (host.indexOf(':') !== -1 && host.charAt(0) !== '[') {
    host = `[${host}]`;
  }
  return `${protocol}//${host}${cookiePath}`;
}

module.exports = {
  normalizeCookieDomain,
  buildCookieRemovalUrl,
};
