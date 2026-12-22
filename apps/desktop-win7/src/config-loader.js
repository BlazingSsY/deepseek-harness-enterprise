'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeHostname } = require('./cert-verifier');

const DEFAULT_SERVER_URL = 'https://harness.jz';
const PORTABLE_FLAG_NAME = 'portable.flag';
const OVERRIDE_CONFIG_NAME = 'win7-client.config.json';
const PREFERENCES_FILE_NAME = 'preferences.json';

function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function readTextFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return raw.length > 0 ? raw : null;
  } catch (_) {
    return null;
  }
}

function isLoopbackHost(hostname) {
  const normalized = normalizeHostname(hostname);
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

/**
 * Validate and normalize a server URL.
 * Strictly requires https: except when DSH_WIN7_ALLOW_INSECURE_LOOPBACK=1 for local loopback.
 * @param {string} rawUrl
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ok: boolean, origin: string, error?: string }}
 */
function parseAndValidateServerUrl(rawUrl, env = process.env) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, origin: DEFAULT_SERVER_URL, error: '服务器地址不能为空' };
  }
  let value = rawUrl.trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    value = `https://${value}`;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    return { ok: false, origin: DEFAULT_SERVER_URL, error: '服务器地址格式无效' };
  }

  if (parsed.protocol === 'https:') {
    return { ok: true, origin: parsed.origin };
  }

  const allowLoopback = Boolean(env && env.DSH_WIN7_ALLOW_INSECURE_LOOPBACK === '1');
  if (parsed.protocol === 'http:' && allowLoopback && isLoopbackHost(parsed.hostname)) {
    return { ok: true, origin: parsed.origin };
  }

  return {
    ok: false,
    origin: DEFAULT_SERVER_URL,
    error: '安全策略要求必须使用 https:// 协议连接企业服务器（禁止明文 http://）',
  };
}

/**
 * Normalize a server URL (trim, enforce https:, strip trailing slashes).
 * Falls back to DEFAULT_SERVER_URL if invalid or insecure.
 * @param {string} rawUrl
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function normalizeServerUrl(rawUrl, env = process.env) {
  const result = parseAndValidateServerUrl(rawUrl, env);
  return result.ok ? result.origin : DEFAULT_SERVER_URL;
}

/**
 * Detect whether the application should run in portable mode by checking
 * for `portable.flag` beside the executable.
 * @param {string} execPath
 * @returns {{ isPortable: boolean, execDir: string, userDataDir: string | null }}
 */
function detectPortableMode(execPath) {
  const execDir = execPath ? path.dirname(execPath) : process.cwd();
  const flagPath = path.join(execDir, PORTABLE_FLAG_NAME);
  if (fs.existsSync(flagPath)) {
    return {
      isPortable: true,
      execDir,
      userDataDir: path.join(execDir, 'userData'),
    };
  }
  return {
    isPortable: false,
    execDir,
    userDataDir: null,
  };
}

/**
 * Load runtime configuration, merging embedded resources/config.json,
 * adjacent win7-client.config.json override, user serverUrl override, and env vars.
 * @param {object} options
 * @param {string} options.embeddedResourceDir
 * @param {string} options.execDir
 * @param {string} [options.userServerUrlOverride]
 * @param {NodeJS.ProcessEnv} [options.env]
 */
function loadRuntimeConfig({
  embeddedResourceDir,
  execDir,
  userServerUrlOverride = '',
  env = process.env,
}) {
  const embeddedConfigPath = path.join(embeddedResourceDir, 'config.json');
  const embeddedConfig = readJsonFileSafe(embeddedConfigPath) || {};

  const overrideConfigPath = execDir ? path.join(execDir, OVERRIDE_CONFIG_NAME) : '';
  const overrideConfig = readJsonFileSafe(overrideConfigPath) || {};

  const mergedServerUrl = normalizeServerUrl(
    (env && env.DSH_WIN7_SERVER_URL)
      || userServerUrlOverride
      || overrideConfig.serverUrl
      || embeddedConfig.serverUrl
      || DEFAULT_SERVER_URL,
    env,
  );

  const clientKey = String(
    (env && env.DSH_WIN7_CLIENT_KEY)
      || overrideConfig.clientKey
      || embeddedConfig.clientKey
      || '',
  ).trim();

  // Resolve CA certificate PEM with priority:
  // 1. Env DSH_WIN7_CA_PEM_PATH
  // 2. Override config caCertPath (relative to execDir)
  // 3. Adjacent ca.pem in execDir
  // 4. Embedded config caCertPath / embeddedResourceDir/ca.pem
  const caCandidates = [];
  if (env && env.DSH_WIN7_CA_PEM_PATH) {
    caCandidates.push(path.resolve(env.DSH_WIN7_CA_PEM_PATH));
  }
  if (overrideConfig.caCertPath && execDir) {
    caCandidates.push(path.resolve(execDir, overrideConfig.caCertPath));
  }
  if (execDir) {
    caCandidates.push(path.join(execDir, 'ca.pem'));
  }
  if (embeddedConfig.caCertPath) {
    caCandidates.push(path.resolve(embeddedResourceDir, embeddedConfig.caCertPath));
  }
  caCandidates.push(path.join(embeddedResourceDir, 'ca.pem'));

  let caPem = null;
  let caSourcePath = null;
  for (const candidate of caCandidates) {
    const content = readTextFileSafe(candidate);
    if (content && content.includes('BEGIN CERTIFICATE')) {
      caPem = content;
      caSourcePath = candidate;
      break;
    }
  }

  const targetHostnames = new Set();
  try {
    targetHostnames.add(normalizeHostname(new URL(mergedServerUrl).hostname));
  } catch (_) {
    targetHostnames.add('harness.jz');
  }

  const extraHosts = []
    .concat(Array.isArray(embeddedConfig.additionalTargetHosts) ? embeddedConfig.additionalTargetHosts : [])
    .concat(Array.isArray(overrideConfig.additionalTargetHosts) ? overrideConfig.additionalTargetHosts : []);
  for (const host of extraHosts) {
    const normalized = normalizeHostname(host);
    if (normalized) targetHostnames.add(normalized);
  }

  return {
    serverUrl: mergedServerUrl,
    clientKey,
    caPem,
    caSourcePath,
    hasEmbeddedCa: Boolean(caPem),
    hasClientKey: Boolean(clientKey && clientKey !== 'REPLACE_WITH_ENTERPRISE_CLIENT_KEY'),
    overrideConfigFound: Boolean(overrideConfigPath && fs.existsSync(overrideConfigPath)),
    targetHostnames: Array.from(targetHostnames),
  };
}

const MAX_TRUSTED_TUNNEL_ORIGINS = 100;
const MAX_TRUSTED_TUNNEL_SERVERS = 20;

function normalizeTrustedTunnelOriginKey(rawOrigin) {
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return '';
  let parsed;
  try {
    parsed = new URL(rawOrigin.trim());
  } catch (_) {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  return parsed.origin;
}

function normalizeServerOriginForPrefs(rawServerOrigin, fallbackServerUrl) {
  const explicit = normalizeTrustedTunnelOriginKey(rawServerOrigin);
  if (explicit) return explicit;
  const fallback = normalizeTrustedTunnelOriginKey(fallbackServerUrl);
  if (fallback) return fallback;
  return normalizeTrustedTunnelOriginKey(DEFAULT_SERVER_URL) || DEFAULT_SERVER_URL;
}

function normalizeTrustedTunnelOriginEntry(rawEntry) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null;
  if (typeof rawEntry.origin !== 'string' || !rawEntry.origin.trim()) return null;
  let tlsMode;
  if (rawEntry.tlsMode === 'strict' || rawEntry.tlsMode === 'insecure-allowed') {
    tlsMode = rawEntry.tlsMode;
  } else if (typeof rawEntry.allowInsecureTls === 'boolean') {
    tlsMode = rawEntry.allowInsecureTls ? 'insecure-allowed' : 'strict';
  } else {
    return null;
  }
  const grantedAt = Number(rawEntry.grantedAt);
  if (!Number.isFinite(grantedAt) || grantedAt < 0) return null;
  let parsed;
  try {
    parsed = new URL(rawEntry.origin.trim());
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.origin !== rawEntry.origin.trim()) return null;
  return {
    origin: parsed.origin,
    tlsMode,
    grantedAt,
  };
}

function normalizeTrustedTunnelOrigins(rawList) {
  if (!Array.isArray(rawList)) return [];
  const byOrigin = new Map();
  for (const rawEntry of rawList) {
    const normalized = normalizeTrustedTunnelOriginEntry(rawEntry);
    if (!normalized) continue;
    byOrigin.set(normalized.origin, normalized);
  }
  const list = Array.from(byOrigin.values());
  if (list.length > MAX_TRUSTED_TUNNEL_ORIGINS) {
    return list.slice(list.length - MAX_TRUSTED_TUNNEL_ORIGINS);
  }
  return list;
}

function normalizeTrustedTunnelOriginsByServer(rawBuckets) {
  const result = {};
  if (!rawBuckets || typeof rawBuckets !== 'object' || Array.isArray(rawBuckets)) {
    return result;
  }
  for (const [rawServerOrigin, rawList] of Object.entries(rawBuckets)) {
    const serverOrigin = normalizeTrustedTunnelOriginKey(rawServerOrigin);
    if (!serverOrigin) continue;
    const list = normalizeTrustedTunnelOrigins(rawList);
    if (list.length > 0) {
      result[serverOrigin] = list;
    }
  }
  const keys = Object.keys(result);
  if (keys.length > MAX_TRUSTED_TUNNEL_SERVERS) {
    const trimmed = {};
    for (const key of keys.slice(keys.length - MAX_TRUSTED_TUNNEL_SERVERS)) {
      trimmed[key] = result[key];
    }
    return trimmed;
  }
  return result;
}

function hasLegacyTunnelEntryShape(rawBuckets) {
  if (!rawBuckets || typeof rawBuckets !== 'object' || Array.isArray(rawBuckets)) return false;
  for (const rawList of Object.values(rawBuckets)) {
    if (!Array.isArray(rawList)) continue;
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (!Object.prototype.hasOwnProperty.call(entry, 'tlsMode')
        && Object.prototype.hasOwnProperty.call(entry, 'allowInsecureTls')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Persistent user preferences store.
 * Strictly stores only non-sensitive login convenience fields (never passwords or tokens).
 * Trusted tunnel origins are bucketed by normalized enterprise server origin and each
 * entry binds an explicit tlsMode ('strict' or 'insecure-allowed') without silent upgrade.
 */
class UserPreferencesStore {
  constructor(userDataDir) {
    this.filePath = path.join(userDataDir, PREFERENCES_FILE_NAME);
  }

  load() {
    const data = readJsonFileSafe(this.filePath) || {};
    const serverUrlOverride = typeof data.serverUrlOverride === 'string' ? data.serverUrlOverride : '';
    const trustedTunnelOriginsByServer = normalizeTrustedTunnelOriginsByServer(
      data.trustedTunnelOriginsByServer,
    );
    const legacyList = Array.isArray(data.trustedTunnelOrigins)
      ? normalizeTrustedTunnelOrigins(data.trustedTunnelOrigins)
      : [];
    if (legacyList.length > 0) {
      const legacyServerOrigin = normalizeServerOriginForPrefs('', serverUrlOverride);
      const existing = Array.isArray(trustedTunnelOriginsByServer[legacyServerOrigin])
        ? trustedTunnelOriginsByServer[legacyServerOrigin].slice()
        : [];
      const seen = new Set(existing.map((item) => item.origin));
      for (const item of legacyList) {
        if (!seen.has(item.origin)) {
          existing.push(item);
          seen.add(item.origin);
        }
      }
      const bounded = existing.length > MAX_TRUSTED_TUNNEL_ORIGINS
        ? existing.slice(existing.length - MAX_TRUSTED_TUNNEL_ORIGINS)
        : existing;
      trustedTunnelOriginsByServer[legacyServerOrigin] = bounded;
    }

    const hasLegacyAccountFields =
      Object.prototype.hasOwnProperty.call(data, 'rememberUsername') ||
      Object.prototype.hasOwnProperty.call(data, 'username') ||
      Object.prototype.hasOwnProperty.call(data, 'companyId');
    const hasLegacyTunnelFields =
      Object.prototype.hasOwnProperty.call(data, 'trustedTunnelOrigins') ||
      hasLegacyTunnelEntryShape(data.trustedTunnelOriginsByServer);
    if (hasLegacyAccountFields || hasLegacyTunnelFields) {
      // Opportunistically migrate/scrub legacy account fields and legacy whitelist shape.
      try {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.writeFileSync(
          this.filePath,
          JSON.stringify({ serverUrlOverride, trustedTunnelOriginsByServer }, null, 2),
          'utf8',
        );
      } catch (_) {
        // Ignore cleanup write failures; legacy fields are never returned anyway.
      }
    }
    return {
      rememberUsername: false,
      username: '',
      companyId: '',
      serverUrlOverride,
      trustedTunnelOriginsByServer,
    };
  }

  save(nextPrefs) {
    const current = this.load();
    const input = nextPrefs && typeof nextPrefs === 'object' ? nextPrefs : {};
    let trustedTunnelOriginsByServer;
    if (Object.prototype.hasOwnProperty.call(input, 'trustedTunnelOriginsByServer')) {
      trustedTunnelOriginsByServer = normalizeTrustedTunnelOriginsByServer(
        input.trustedTunnelOriginsByServer,
      );
    } else if (Object.prototype.hasOwnProperty.call(input, 'trustedTunnelOrigins')) {
      // Backwards-compatible save path for legacy callers.
      trustedTunnelOriginsByServer = normalizeTrustedTunnelOriginsByServer(
        current.trustedTunnelOriginsByServer,
      );
      const serverOrigin = normalizeServerOriginForPrefs(
        input.serverOrigin,
        typeof input.serverUrlOverride === 'string' ? input.serverUrlOverride : current.serverUrlOverride,
      );
      const list = normalizeTrustedTunnelOrigins(input.trustedTunnelOrigins);
      if (list.length > 0) trustedTunnelOriginsByServer[serverOrigin] = list;
      else delete trustedTunnelOriginsByServer[serverOrigin];
    } else {
      trustedTunnelOriginsByServer = normalizeTrustedTunnelOriginsByServer(
        current.trustedTunnelOriginsByServer,
      );
    }
    const sanitized = {
      serverUrlOverride:
        typeof input.serverUrlOverride === 'string'
          ? input.serverUrlOverride.trim()
          : current.serverUrlOverride,
      trustedTunnelOriginsByServer,
    };

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(sanitized, null, 2), 'utf8');
    return sanitized;
  }

  getTrustedTunnelEntry(origin, serverOrigin) {
    const normalized = normalizeTrustedTunnelOriginKey(origin);
    if (!normalized) return null;
    const current = this.load();
    const resolvedServer = normalizeServerOriginForPrefs(serverOrigin, current.serverUrlOverride);
    const bucket = current.trustedTunnelOriginsByServer[resolvedServer];
    if (!Array.isArray(bucket)) return null;
    const entry = bucket.find((item) => item.origin === normalized);
    return entry ? Object.assign({}, entry) : null;
  }

  grantTrustedTunnelOrigin(origin, options = {}) {
    const normalized = normalizeTrustedTunnelOriginKey(origin);
    if (!normalized) {
      throw new Error('无效的本机/内网模型地址');
    }
    const grantedAt = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    let tlsMode;
    if (options.tlsMode === 'strict' || options.tlsMode === 'insecure-allowed') {
      tlsMode = options.tlsMode;
    } else {
      tlsMode = Boolean(options.allowInsecureTls) ? 'insecure-allowed' : 'strict';
    }
    const current = this.load();
    const resolvedServer = normalizeServerOriginForPrefs(options.serverOrigin, current.serverUrlOverride);
    const buckets = Object.assign({}, current.trustedTunnelOriginsByServer);
    const list = Array.isArray(buckets[resolvedServer]) ? buckets[resolvedServer].slice() : [];
    const existingIndex = list.findIndex((item) => item.origin === normalized);
    if (existingIndex >= 0) {
      list[existingIndex] = {
        origin: normalized,
        tlsMode,
        grantedAt,
      };
    } else {
      list.push({ origin: normalized, tlsMode, grantedAt });
    }
    const bounded = list.length > MAX_TRUSTED_TUNNEL_ORIGINS
      ? list.slice(list.length - MAX_TRUSTED_TUNNEL_ORIGINS)
      : list;
    buckets[resolvedServer] = bounded;
    this.save({
      serverUrlOverride: current.serverUrlOverride,
      trustedTunnelOriginsByServer: buckets,
    });
    return this.getTrustedTunnelEntry(normalized, resolvedServer);
  }

  revokeTrustedTunnelOrigin(origin, serverOrigin) {
    const normalized = normalizeTrustedTunnelOriginKey(origin);
    if (!normalized) return false;
    const current = this.load();
    const resolvedServer = normalizeServerOriginForPrefs(serverOrigin, current.serverUrlOverride);
    const buckets = Object.assign({}, current.trustedTunnelOriginsByServer);
    const list = Array.isArray(buckets[resolvedServer]) ? buckets[resolvedServer] : [];
    const nextList = list.filter((item) => item.origin !== normalized);
    if (nextList.length === list.length) return false;
    if (nextList.length > 0) buckets[resolvedServer] = nextList;
    else delete buckets[resolvedServer];
    this.save({
      serverUrlOverride: current.serverUrlOverride,
      trustedTunnelOriginsByServer: buckets,
    });
    return true;
  }

  clearTrustedTunnelOrigins(serverOrigin) {
    const current = this.load();
    const resolvedServer = normalizeServerOriginForPrefs(serverOrigin, current.serverUrlOverride);
    const buckets = Object.assign({}, current.trustedTunnelOriginsByServer);
    if (!Object.prototype.hasOwnProperty.call(buckets, resolvedServer)) return false;
    delete buckets[resolvedServer];
    this.save({
      serverUrlOverride: current.serverUrlOverride,
      trustedTunnelOriginsByServer: buckets,
    });
    return true;
  }
}

module.exports = {
  DEFAULT_SERVER_URL,
  PORTABLE_FLAG_NAME,
  OVERRIDE_CONFIG_NAME,
  MAX_TRUSTED_TUNNEL_ORIGINS,
  parseAndValidateServerUrl,
  normalizeServerUrl,
  detectPortableMode,
  loadRuntimeConfig,
  UserPreferencesStore,
};
