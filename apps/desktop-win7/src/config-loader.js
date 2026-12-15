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

/**
 * Persistent user preferences store.
 * Strictly stores only non-sensitive login convenience fields (never passwords or tokens).
 */
class UserPreferencesStore {
  constructor(userDataDir) {
    this.filePath = path.join(userDataDir, PREFERENCES_FILE_NAME);
  }

  load() {
    const data = readJsonFileSafe(this.filePath) || {};
    return {
      rememberUsername: Boolean(data.rememberUsername),
      username: typeof data.username === 'string' ? data.username : '',
      companyId: typeof data.companyId === 'string' ? data.companyId : '',
      serverUrlOverride: typeof data.serverUrlOverride === 'string' ? data.serverUrlOverride : '',
    };
  }

  save(nextPrefs) {
    const current = this.load();
    const sanitized = {
      rememberUsername:
        typeof nextPrefs.rememberUsername === 'boolean'
          ? nextPrefs.rememberUsername
          : current.rememberUsername,
      username:
        typeof nextPrefs.username === 'string' ? nextPrefs.username.trim() : current.username,
      companyId:
        typeof nextPrefs.companyId === 'string' ? nextPrefs.companyId.trim() : current.companyId,
      serverUrlOverride:
        typeof nextPrefs.serverUrlOverride === 'string'
          ? nextPrefs.serverUrlOverride.trim()
          : current.serverUrlOverride,
    };

    if (!sanitized.rememberUsername) {
      sanitized.username = '';
    }

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(sanitized, null, 2), 'utf8');
    return sanitized;
  }
}

module.exports = {
  DEFAULT_SERVER_URL,
  PORTABLE_FLAG_NAME,
  OVERRIDE_CONFIG_NAME,
  parseAndValidateServerUrl,
  normalizeServerUrl,
  detectPortableMode,
  loadRuntimeConfig,
  UserPreferencesStore,
};
