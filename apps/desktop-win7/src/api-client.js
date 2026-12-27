'use strict';

const http = require('http');
const https = require('https');

/**
 * Parse a single Set-Cookie header string into an Electron session.cookies.set compatible object.
 * @param {string} rawHeader
 * @param {string} originUrl
 */
function parseSetCookieHeader(rawHeader, originUrl) {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return null;
  const parts = rawHeader.split(';').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  const first = parts[0];
  const eqIdx = first.indexOf('=');
  if (eqIdx <= 0) return null;

  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  const parsedOrigin = new URL(originUrl);

  const cookie = {
    url: parsedOrigin.origin,
    name,
    value,
    path: '/',
    httpOnly: false,
    secure: parsedOrigin.protocol === 'https:',
    sameSite: 'lax',
  };

  for (let i = 1; i < parts.length; i += 1) {
    const attr = parts[i];
    const attrEq = attr.indexOf('=');
    const key = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
    const val = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : '';

    if (key === 'path' && val) {
      cookie.path = val;
    } else if (key === 'domain' && val) {
      cookie.domain = val;
    } else if (key === 'httponly') {
      cookie.httpOnly = true;
    } else if (key === 'secure') {
      cookie.secure = true;
    } else if (key === 'samesite') {
      const lowered = val.toLowerCase();
      if (lowered === 'strict' || lowered === 'lax' || lowered === 'none') {
        cookie.sameSite = lowered === 'none' ? 'no_restriction' : lowered;
      }
    } else if (key === 'max-age') {
      const seconds = Number(val);
      if (Number.isFinite(seconds)) {
        cookie.expirationDate = Math.floor(Date.now() / 1000) + Math.max(0, Math.floor(seconds));
      }
    } else if (key === 'expires' && !cookie.expirationDate) {
      const epochMs = Date.parse(val);
      if (Number.isFinite(epochMs)) {
        cookie.expirationDate = Math.floor(epochMs / 1000);
      }
    }
  }

  return cookie;
}

/**
 * Extract a named cookie from an array of Set-Cookie headers.
 * @param {string | string[] | undefined} setCookieHeaders
 * @param {string} cookieName
 * @param {string} originUrl
 */
function findSetCookie(setCookieHeaders, cookieName, originUrl) {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : typeof setCookieHeaders === 'string'
      ? [setCookieHeaders]
      : [];

  for (const raw of list) {
    const parsed = parseSetCookieHeader(raw, originUrl);
    if (parsed && parsed.name === cookieName) {
      return parsed;
    }
  }
  return null;
}

/**
 * Low-level HTTP/HTTPS JSON request helper compatible with Node 16.17 (Electron 22).
 * Explicitly passes embedded CA and enforces rejectUnauthorized: true for HTTPS.
 */
function requestJson({
  baseUrl,
  method = 'GET',
  pathname,
  headers = {},
  body = undefined,
  caPem = null,
  timeoutMs = 15000,
}) {
  return new Promise((resolve, reject) => {
    let targetUrl;
    try {
      targetUrl = new URL(pathname, baseUrl);
    } catch (err) {
      reject(new Error(`无效的服务器地址: ${baseUrl}`));
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const payload = body === undefined ? null : JSON.stringify(body);

    const requestHeaders = Object.assign(
      {
        Accept: 'application/json',
      },
      headers,
    );

    const upperMethod = String(method || 'GET').toUpperCase();
    const hasOriginHeader = Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'origin');
    const baseOrigin = new URL(baseUrl).origin;
    if (upperMethod !== 'GET' && upperMethod !== 'HEAD' && !hasOriginHeader && targetUrl.origin === baseOrigin) {
      requestHeaders.Origin = baseOrigin;
    }

    if (payload !== null) {
      requestHeaders['Content-Type'] = 'application/json';
      requestHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const options = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers: requestHeaders,
      timeout: timeoutMs,
    };

    if (isHttps) {
      options.rejectUnauthorized = true;
      if (caPem) {
        options.ca = caPem;
      }
    }

    let settled = false;
    const resolveOnce = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rejectOnce = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        const rawText = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if (rawText.trim()) {
          try {
            json = JSON.parse(rawText);
          } catch (_) {
            json = null;
          }
        }
        resolveOnce({
          status: res.statusCode || 0,
          headers: res.headers || {},
          body: json,
          rawText,
        });
      });
      res.on('aborted', () => {
        rejectOnce(new Error('服务器响应连接意外中断'));
      });
      res.on('error', (err) => {
        rejectOnce(err);
      });
      res.on('close', () => {
        if (!res.complete) {
          rejectOnce(new Error('服务器响应流未完整结束即关闭'));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('请求超时，请检查企业内网连接'));
    });

    req.on('error', (err) => {
      rejectOnce(err);
    });

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * Extract structured error metadata from enterprise-server JSON envelopes,
 * supporting both `{ error: { code, message, retryAfterSeconds } }` and flat shapes.
 */
function extractEnterpriseError(body) {
  if (!body || typeof body !== 'object') {
    return { code: '', message: '', retryAfterSeconds: null };
  }

  const nested = body.error && typeof body.error === 'object' ? body.error : null;
  const code =
    (nested && typeof nested.code === 'string' && nested.code)
    || (typeof body.error === 'string' && body.error)
    || (typeof body.code === 'string' && body.code)
    || '';

  const message =
    (nested && typeof nested.message === 'string' && nested.message)
    || (typeof body.message === 'string' && body.message)
    || '';

  const rawRetry =
    (nested && nested.retryAfterSeconds !== undefined ? nested.retryAfterSeconds : body.retryAfterSeconds);
  const retryNum = Number(rawRetry);
  const retryAfterSeconds = Number.isFinite(retryNum) && retryNum > 0 ? Math.ceil(retryNum) : null;

  return { code, message, retryAfterSeconds };
}

function mapEnterpriseErrorMessage(status, body, fallback) {
  const { code, message: detail, retryAfterSeconds } = extractEnterpriseError(body);

  if (code === 'account_locked') {
    if (retryAfterSeconds) {
      return `密码错误次数过多，账号已暂时锁定，请 ${retryAfterSeconds} 秒后重试`;
    }
    return '密码错误次数过多，账号已暂时锁定，请稍后再试';
  }

  const dictionary = {
    invalid_credentials: '用户名或密码错误，请重新输入',
    account_disabled: '该账号已被禁用，请联系管理员',
    password_change_required: '首次登录或密码已过期，请先修改密码',
    company_required: '请选择所属单位后再登录',
    company_mismatch: '所选单位与账号所属单位不匹配，请重新选择',
    invalid_company: '所选单位无效，请刷新后重试',
    weak_password: '新密码不符合企业安全强度要求，请重新设置',
    password_reuse_not_allowed: '新密码不能与旧密码相同，请重新设置',
    client_key_invalid: '客户端接入密钥无效，请联系管理员更新客户端配置',
    workspace_capacity_reached: '服务端工作区并发已达上限，请稍后再试',
    token_expired: '登录凭证已过期，请重新登录',
    unauthorized: '身份校验失败，请重新登录',
    service_unavailable: '企业服务暂时不可用，请稍后重试',
  };

  if (code && dictionary[code]) {
    return dictionary[code];
  }
  if (detail) return detail;
  if (status === 401) return '身份认证失败，请重新登录';
  if (status === 403) return '当前账号无访问权限';
  if (status === 503) return '企业服务繁忙或并发已满，请稍后再试';
  return fallback || `请求失败 (HTTP ${status})`;
}

class EnterpriseApiClient {
  constructor(getRuntimeConfig) {
    this.getRuntimeConfig = getRuntimeConfig;
  }

  _cfg() {
    return typeof this.getRuntimeConfig === 'function' ? this.getRuntimeConfig() : this.getRuntimeConfig;
  }

  async fetchCompanies() {
    const cfg = this._cfg();
    const res = await requestJson({
      baseUrl: cfg.serverUrl,
      method: 'GET',
      pathname: '/auth/companies',
      caPem: cfg.caPem,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(mapEnterpriseErrorMessage(res.status, res.body, '获取单位列表失败'));
    }
    const companies = res.body && Array.isArray(res.body.companies) ? res.body.companies : [];
    return companies;
  }

  async login({ username, password, companyId }) {
    const cfg = this._cfg();
    const payload = { username, password };
    if (companyId) payload.companyId = companyId;

    const res = await requestJson({
      baseUrl: cfg.serverUrl,
      method: 'POST',
      pathname: '/auth/login',
      body: payload,
      caPem: cfg.caPem,
    });

    if (res.status < 200 || res.status >= 300 || !res.body || !res.body.accessToken) {
      const parsedErr = extractEnterpriseError(res.body);
      const error = new Error(mapEnterpriseErrorMessage(res.status, res.body, '登录失败'));
      error.status = res.status;
      error.code = parsedErr.code;
      error.retryAfterSeconds = parsedErr.retryAfterSeconds;
      throw error;
    }

    return res.body;
  }

  async changePassword({ accessToken, oldPassword, newPassword }) {
    const cfg = this._cfg();
    const res = await requestJson({
      baseUrl: cfg.serverUrl,
      method: 'POST',
      pathname: '/auth/change-password',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      body: { oldPassword, newPassword },
      caPem: cfg.caPem,
    });

    if (res.status < 200 || res.status >= 300 || !res.body || !res.body.accessToken) {
      const parsedErr = extractEnterpriseError(res.body);
      const error = new Error(mapEnterpriseErrorMessage(res.status, res.body, '修改密码失败'));
      error.status = res.status;
      error.code = parsedErr.code;
      error.retryAfterSeconds = parsedErr.retryAfterSeconds;
      throw error;
    }

    return res.body;
  }

  async refresh({ refreshToken }) {
    const cfg = this._cfg();
    const res = await requestJson({
      baseUrl: cfg.serverUrl,
      method: 'POST',
      pathname: '/auth/refresh',
      body: { refreshToken },
      caPem: cfg.caPem,
    });

    if (res.status < 200 || res.status >= 300 || !res.body || !res.body.accessToken) {
      const parsedErr = extractEnterpriseError(res.body);
      const error = new Error(mapEnterpriseErrorMessage(res.status, res.body, '刷新登录会话失败'));
      error.status = res.status;
      error.code = parsedErr.code;
      throw error;
    }

    return res.body;
  }

  async logout({ refreshToken }) {
    if (!refreshToken) return;
    const cfg = this._cfg();
    await requestJson({
      baseUrl: cfg.serverUrl,
      method: 'POST',
      pathname: '/auth/logout',
      body: { refreshToken },
      caPem: cfg.caPem,
      timeoutMs: 2500,
    }).catch(() => {});
  }

  async createHostedSession({ accessToken, refreshToken }) {
    const cfg = this._cfg();
    const headers = {
      Authorization: `Bearer ${accessToken}`,
    };
    if (cfg.clientKey) {
      headers['X-Dsh-Client-Key'] = cfg.clientKey;
    }

    const res = await requestJson({
      baseUrl: cfg.serverUrl,
      method: 'POST',
      pathname: '/app/session',
      headers,
      body: { refreshToken },
      caPem: cfg.caPem,
      timeoutMs: 35000,
    });

    if (res.status < 200 || res.status >= 300) {
      const parsedErr = extractEnterpriseError(res.body);
      const error = new Error(mapEnterpriseErrorMessage(res.status, res.body, '建立工作区会话失败'));
      error.status = res.status;
      error.code = parsedErr.code;
      throw error;
    }

    const cookie = findSetCookie(res.headers['set-cookie'], 'dsh_hosted_session', cfg.serverUrl);
    if (!cookie) {
      const error = new Error('服务端未返回有效的托管会话 Cookie (dsh_hosted_session)');
      error.status = 502;
      throw error;
    }

    const relativeAppUrl = (res.body && res.body.appUrl) || '/app/';
    let serverOrigin;
    let resolvedAppUrl;
    try {
      serverOrigin = new URL(cfg.serverUrl).origin;
      resolvedAppUrl = new URL(relativeAppUrl, cfg.serverUrl);
    } catch (_) {
      throw new Error('服务端返回的托管工作区地址越界或非同源');
    }
    const appPathname = resolvedAppUrl.pathname;
    const isAllowedAppPath = appPathname === '/app' || appPathname.startsWith('/app/');
    if (
      resolvedAppUrl.origin !== serverOrigin
      || !isAllowedAppPath
      || resolvedAppUrl.username
      || resolvedAppUrl.password
    ) {
      throw new Error('服务端返回的托管工作区地址越界或非同源');
    }
    const appUrl = resolvedAppUrl.toString();

    return {
      ok: true,
      appUrl,
      userId: (res.body && res.body.userId) || '',
      expiresAt: (res.body && res.body.expiresAt) || 0,
      cookie,
    };
  }

  async deleteHostedSession({ cookieValue }) {
    const cfg = this._cfg();
    const headers = {};
    if (cookieValue) {
      headers.Cookie = `dsh_hosted_session=${cookieValue}`;
    }
    await requestJson({
      baseUrl: cfg.serverUrl,
      method: 'DELETE',
      pathname: '/app/session',
      headers,
      caPem: cfg.caPem,
      timeoutMs: 2500,
    }).catch(() => {});
  }
}

module.exports = {
  parseSetCookieHeader,
  findSetCookie,
  requestJson,
  extractEnterpriseError,
  mapEnterpriseErrorMessage,
  EnterpriseApiClient,
};
