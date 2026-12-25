'use strict';

/**
 * Electron main-process local LLM tunnel client.
 * Connects to enterprise-server `/app/__local-llm-tunnel` with the signed
 * `dsh_hosted_session` cookie, executes approved http/https upstream requests,
 * and streams response chunks back with per-request cancellation.
 */

const https = require('https');
const http = require('http');
const net = require('net');
const dns = require('dns');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { WebSocketClient } = require('./local-llm-ws');

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

const MAX_HEADER_COUNT = 200;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_REQUESTS = 16;
const MAX_TUNNEL_CHUNK_BYTES = 256 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000;
const DEFAULT_AUTHORIZE_TIMEOUT_MS = 60000;
const DENY_COOLDOWN_MS = 600000;
const SERVER_DENY_WINDOW_MS = 600000;
const SERVER_DENY_THRESHOLD = 3;
const SERVER_DENY_COOLDOWN_MS = 600000;
const MAX_DENY_COOLDOWNS = 256;
const LOOPBACK_LOOKUP_TIMEOUT_MS = 1000;
const BLOCKED_METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata',
  'metadata.azure.internal',
]);

function stripIpBrackets(value) {
  let text = String(value || '').trim();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  return text;
}

function stripIpZone(value) {
  const text = String(value || '');
  const zoneIndex = text.indexOf('%');
  return zoneIndex >= 0 ? text.slice(0, zoneIndex) : text;
}

function parseIpv4Octets(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    octets.push(num);
  }
  return octets;
}

function expandIpv6Groups(rawValue) {
  let value = stripIpBrackets(stripIpZone(String(rawValue || '').trim())).toLowerCase();
  if (!value) return null;
  const lastColon = value.lastIndexOf(':');
  if (lastColon >= 0) {
    const tail = value.slice(lastColon + 1);
    if (tail.includes('.')) {
      const octets = parseIpv4Octets(tail);
      if (!octets) return null;
      const high = ((octets[0] << 8) | octets[1]).toString(16);
      const low = ((octets[2] << 8) | octets[3]).toString(16);
      value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
    }
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const headGroups = halves[0] ? halves[0].split(':') : [];
  const tailGroups = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - headGroups.length - tailGroups.length;
    if (missing < 0) return null;
    groups = headGroups.concat(new Array(missing).fill('0'), tailGroups);
  } else {
    groups = headGroups;
  }
  if (groups.length !== 8) return null;
  const parsed = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
    parsed.push(parseInt(group, 16));
  }
  return parsed;
}

function isBlockedIpv4Octets(octets) {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (cloud metadata / link-local)
  if (a >= 224 && a <= 239) return true; // 224.0.0.0/4 multicast
  if (a >= 240) return true; // 240.0.0.0/4 reserved + broadcast
  return false;
}

/**
 * Hard-block dangerous / link-local / metadata / multicast / unspecified IP addresses.
 * Private LAN ranges (10/8, 172.16/12, 192.168/16, 100.64/10 CGNAT, fc00::/7) and
 * loopback stay allowed subject to explicit local user trust approval.
 */
function isBlockedTunnelIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  let value = stripIpBrackets(stripIpZone(rawIp.trim()));
  if (!value) return false;
  const family = net.isIP(value);
  if (family === 4) {
    const octets = parseIpv4Octets(value);
    return !octets || isBlockedIpv4Octets(octets);
  }
  if (family === 6) {
    const groups = expandIpv6Groups(value);
    if (!groups) return true;
    if (groups.every((group) => group === 0)) return true; // ::
    if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    const isIpv4Mapped =
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
      && groups[4] === 0 && groups[5] === 0xffff;
    if (isIpv4Mapped) {
      const octets = [
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ];
      return isBlockedIpv4Octets(octets);
    }
    return false;
  }
  return false;
}

function isLoopbackIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  const value = stripIpBrackets(stripIpZone(rawIp.trim()));
  if (!value) return false;
  const family = net.isIP(value);
  if (family === 4) {
    const octets = parseIpv4Octets(value);
    return Boolean(octets) && octets[0] === 127;
  }
  if (family === 6) {
    const groups = expandIpv6Groups(value);
    if (!groups) return false;
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
      && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) {
      return true;
    }
    const isIpv4Mapped =
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
      && groups[4] === 0 && groups[5] === 0xffff;
    if (isIpv4Mapped) {
      const octets = [
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ];
      return octets[0] === 127;
    }
  }
  return false;
}

function normalizeHostnameForPolicy(rawHostname) {
  let value = stripIpBrackets(String(rawHostname || '').trim()).toLowerCase();
  while (value.endsWith('.')) value = value.slice(0, -1);
  return value;
}

function isLoopbackHostname(rawHostname) {
  const normalized = normalizeHostnameForPolicy(rawHostname);
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (net.isIP(normalized) !== 0) return isLoopbackIp(normalized);
  return false;
}

function isBlockedMetadataHostname(rawHostname) {
  const normalized = normalizeHostnameForPolicy(rawHostname);
  if (!normalized) return false;
  return BLOCKED_METADATA_HOSTNAMES.has(normalized);
}

function isAllowedTargetProtocol(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function sanitizeForwardHeaders(rawHeaders) {
  const input = rawHeaders && typeof rawHeaders === 'object' ? rawHeaders : {};
  const connectionTokens = new Set();
  for (const [name, value] of Object.entries(input)) {
    if (name.toLowerCase() === 'connection' && typeof value === 'string') {
      for (const token of value.split(',')) {
        const normalized = token.trim().toLowerCase();
        if (normalized) connectionTokens.add(normalized);
      }
    }
  }
  const output = {};
  for (const [name, value] of Object.entries(input)) {
    if (typeof value !== 'string') continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    output[lower] = value;
  }
  return output;
}

function filterResponseHeaders(rawHeaders, decoded) {
  const input = rawHeaders && typeof rawHeaders === 'object' ? rawHeaders : {};
  const connectionTokens = new Set();
  for (const [name, value] of Object.entries(input)) {
    if (name.toLowerCase() === 'connection') {
      const list = Array.isArray(value) ? value : [value];
      for (const entry of list) {
        if (typeof entry !== 'string') continue;
        for (const token of entry.split(',')) {
          const normalized = token.trim().toLowerCase();
          if (normalized) connectionTokens.add(normalized);
        }
      }
    }
  }
  const output = {};
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    if (decoded && (lower === 'content-encoding' || lower === 'content-length')) continue;
    if (Array.isArray(value)) output[lower] = value.join(', ');
    else output[lower] = String(value);
  }
  return output;
}

function decodedStreamFor(response) {
  const rawEncoding = response.headers['content-encoding'];
  const firstEncoding = Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding;
  const encoding = typeof firstEncoding === 'string' ? firstEncoding.trim().toLowerCase() : '';
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return { stream: response.pipe(zlib.createGunzip()), decoded: true };
  }
  if (encoding === 'deflate') {
    return { stream: response.pipe(zlib.createInflate()), decoded: true };
  }
  if (encoding === 'br') {
    return { stream: response.pipe(zlib.createBrotliDecompress()), decoded: true };
  }
  return { stream: response, decoded: false };
}

function buildTunnelUrl(serverUrl) {
  const origin = new URL(String(serverUrl));
  if (origin.protocol !== 'https:' && origin.protocol !== 'http:') {
    throw new Error('企业服务器地址必须为 http/https');
  }
  const protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  return new URL('/app/__local-llm-tunnel', `${protocol}//${origin.host}`);
}

class LocalLlmTunnelClient extends EventEmitter {
  constructor(options = {}) {
    super();
    if (typeof options.getServerUrl !== 'function') {
      throw new Error('LocalLlmTunnelClient requires getServerUrl()');
    }
    this.getServerUrl = options.getServerUrl;
    this.getCookie = typeof options.getCookie === 'function'
      ? options.getCookie
      : async () => options.cookie || '';
    this.getCaPem = typeof options.getCaPem === 'function' ? options.getCaPem : () => null;
    this.logger = options.logger || null;
    this.pingIntervalMs = options.pingIntervalMs || 25000;
    this.pongTimeoutMs = options.pongTimeoutMs || 75000;
    this.minReconnectDelayMs = options.minReconnectDelayMs || 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs || 30000;
    this.autoReconnect = options.autoReconnect !== false;
    this.maxConcurrentRequests = options.maxConcurrentRequests || MAX_CONCURRENT_REQUESTS;
    this.maxRequestBodyBytes = options.maxRequestBodyBytes || MAX_REQUEST_BODY_BYTES;
    this.handshakeTimeoutMs = Number.isFinite(Number(options.handshakeTimeoutMs)) && Number(options.handshakeTimeoutMs) > 0
      ? Number(options.handshakeTimeoutMs)
      : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.preferencesStore = options.preferencesStore || null;
    this.authorizeTargetOrigin = typeof options.authorizeTargetOrigin === 'function'
      ? options.authorizeTargetOrigin
      : null;
    this.allowUnpromptedTargetsForTest = options.allowUnpromptedTargetsForTest === true;
    this.authorizeTimeoutMs = Number.isFinite(Number(options.authorizeTimeoutMs)) && Number(options.authorizeTimeoutMs) > 0
      ? Number(options.authorizeTimeoutMs)
      : DEFAULT_AUTHORIZE_TIMEOUT_MS;
    this.denyCooldownMs = Number.isFinite(Number(options.denyCooldownMs)) && Number(options.denyCooldownMs) >= 0
      ? Number(options.denyCooldownMs)
      : DENY_COOLDOWN_MS;
    this.serverDenyWindowMs = Number.isFinite(Number(options.serverDenyWindowMs)) && Number(options.serverDenyWindowMs) >= 0
      ? Number(options.serverDenyWindowMs)
      : SERVER_DENY_WINDOW_MS;
    this.serverDenyThreshold = Number.isFinite(Number(options.serverDenyThreshold)) && Number(options.serverDenyThreshold) >= 1
      ? Number(options.serverDenyThreshold)
      : SERVER_DENY_THRESHOLD;
    this.serverDenyCooldownMs = Number.isFinite(Number(options.serverDenyCooldownMs)) && Number(options.serverDenyCooldownMs) >= 0
      ? Number(options.serverDenyCooldownMs)
      : SERVER_DENY_COOLDOWN_MS;
    this.maxDenyCooldowns = Number.isFinite(Number(options.maxDenyCooldowns)) && Number(options.maxDenyCooldowns) >= 1
      ? Number(options.maxDenyCooldowns)
      : MAX_DENY_COOLDOWNS;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.lookupImpl = typeof options.lookupImpl === 'function'
      ? options.lookupImpl
      : (hostname, lookupOptions, callback) => dns.lookup(hostname, lookupOptions, callback);
    this._inflightOriginPrompts = new Map();
    this._denyCooldowns = new Map();
    this._serverDenyHistory = new Map();
    this._serverDenyCooldowns = new Map();
    this._authGeneration = 0;

    this.state = 'idle';
    this.cookieValue = '';
    this.ws = null;
    this.connecting = false;
    this.authRejected = false;
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.lastActivityAt = 0;
    this.requests = new Map();
    this.connectionGeneration = 0;
    this._syncChain = Promise.resolve();
  }

  get connected() {
    return Boolean(this.ws && this.ws.isOpen) && this.state === 'connected';
  }

  _log(level, message) {
    if (this.logger && typeof this.logger[level] === 'function') {
      this.logger[level](`[win7-local-llm-tunnel] ${message}`);
    }
  }

  _setState(next, detail) {
    this.state = next;
    this.emit('state', next, detail);
    if (next === 'connected') this.emit('connected');
    if (next === 'auth_rejected') this.emit('auth_rejected');
    if (next === 'disconnected') this.emit('disconnected');
  }

  /**
   * Refresh the tunnel from the current `dsh_hosted_session` cookie.
   * Connects immediately when a session appears or changes; disconnects on logout.
   */
  syncSession() {
    const run = this._syncChain.then(() => this._doSyncSession());
    this._syncChain = run.catch(() => {});
    return run;
  }

  async _doSyncSession() {
    if (this.stopped) return;
    let nextCookie = '';
    try {
      nextCookie = String((await this.getCookie()) || '').trim();
    } catch (error) {
      this._log('warn', `Failed to read hosted session cookie: ${error && error.message ? error.message : 'unknown error'}`);
      nextCookie = '';
    }
    if (!nextCookie) {
      this._clearSession();
      return;
    }
    if (nextCookie !== this.cookieValue) {
      this.cookieValue = nextCookie;
      this.authRejected = false;
      this.reconnectAttempt = 0;
      this._clearReconnectTimer();
      this._closeActiveConnection();
      this._connect();
      return;
    }
    if (this.authRejected) return;
    if (this.ws || this.connecting || this.reconnectTimer) return;
    this._connect();
  }

  _clearSession() {
    this.cookieValue = '';
    this.authRejected = false;
    this.reconnectAttempt = 0;
    this._clearReconnectTimer();
    this._stopPing();
    this._abortAllRequests();
    const ws = this.ws;
    if (ws) {
      this.ws = null;
      this.connectionGeneration += 1;
      try { ws.close(1000, 'session cleared'); } catch (_) { /* ignore */ }
    }
    this.connecting = false;
    if (!this.stopped && this.state !== 'idle') this._setState('idle');
  }

  _closeActiveConnection() {
    this._stopPing();
    this._abortAllRequests();
    const ws = this.ws;
    if (ws) {
      this.ws = null;
      this.connectionGeneration += 1;
      try { ws.close(1000, 'session updated'); } catch (_) { /* ignore */ }
    }
    this.connecting = false;
  }

  /** Stop the client, close the tunnel, and abort every in-flight upstream request. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.cookieValue = '';
    this.reconnectAttempt = 0;
    this._clearReconnectTimer();
    this._stopPing();
    this._abortAllRequests();
    const ws = this.ws;
    if (ws) {
      this.ws = null;
      this.connectionGeneration += 1;
      try { ws.close(1000, 'client stopped'); } catch (_) { /* ignore */ }
    }
    this.connecting = false;
    this._setState('stopped');
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _startPing() {
    this._stopPing();
    this.lastActivityAt = Date.now();
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || !ws.isOpen) return;
      if (Date.now() - this.lastActivityAt > this.pongTimeoutMs) {
        this._log('warn', 'Tunnel heartbeat timeout; terminating connection');
        try { ws.terminate(); } catch (_) { /* ignore */ }
        return;
      }
      try { ws.sendPing(); } catch (_) { /* ignore */ }
    }, this.pingIntervalMs);
    if (this.pingTimer.unref) this.pingTimer.unref();
  }

  _connect() {
    if (this.stopped || this.authRejected || !this.cookieValue || this.connecting || this.ws) return;
    let tunnelUrl;
    try {
      tunnelUrl = buildTunnelUrl(this.getServerUrl());
    } catch (error) {
      this._log('warn', `Invalid enterprise server URL for tunnel: ${error && error.message ? error.message : 'unknown error'}`);
      this._setState('reconnecting');
      this._scheduleReconnect();
      return;
    }
    const caPem = this.getCaPem();
    const generation = ++this.connectionGeneration;
    let ws;
    try {
      ws = new WebSocketClient(tunnelUrl, {
        headers: { Cookie: `dsh_hosted_session=${this.cookieValue}` },
        ca: tunnelUrl.protocol === 'wss:' && caPem ? caPem : null,
        rejectUnauthorized: true,
        handshakeTimeoutMs: this.handshakeTimeoutMs,
        onActivity: () => {
          this.lastActivityAt = Date.now();
        },
        onOpen: () => {
          if (generation !== this.connectionGeneration || this.ws !== ws) return;
          this.connecting = false;
          this.reconnectAttempt = 0;
          this._startPing();
          this._setState('connected');
        },
        onMessage: (message) => {
          if (generation !== this.connectionGeneration || this.ws !== ws) return;
          this._handleMessage(ws, message);
        },
        onHttpReject: (status) => {
          if (generation !== this.connectionGeneration || this.ws !== ws) return;
          this.connecting = false;
          if (status === 401 || status === 403) {
            this.authRejected = true;
            this._log('warn', `Tunnel rejected with HTTP ${status}; waiting for a new login session`);
            this._setState('auth_rejected');
          }
        },
        onError: (error) => {
          if (generation !== this.connectionGeneration) return;
          this._log('warn', `Tunnel transport error: ${error && error.message ? error.message : 'unknown error'}`);
        },
        onClose: (code, reason) => {
          if (generation !== this.connectionGeneration) return;
          this.connecting = false;
          if (this.ws === ws) this.ws = null;
          this._stopPing();
          this._abortAllRequests();
          if (this.stopped) {
            this._setState('stopped');
            return;
          }
          if (this.authRejected) {
            this._setState('auth_rejected');
            return;
          }
          this._setState('disconnected', { code, reason });
          if (!this.autoReconnect) return;
          this._setState('reconnecting');
          this._scheduleReconnect();
        },
      });
    } catch (error) {
      this._log('warn', `Failed to create tunnel connection: ${error && error.message ? error.message : 'unknown error'}`);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.connecting = true;
    this._setState('connecting');
    ws.connect();
  }

  _scheduleReconnect() {
    if (this.stopped || this.authRejected || !this.cookieValue || !this.autoReconnect) return;
    if (this.reconnectTimer) return;
    const attempt = this.reconnectAttempt;
    const delay = Math.min(this.maxReconnectDelayMs, this.minReconnectDelayMs * Math.pow(2, attempt));
    this.reconnectAttempt = attempt + 1;
    this._log('info', `Scheduling tunnel reconnect in ${delay}ms (attempt ${attempt + 1})`);
    this.emit('reconnect_scheduled', delay);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  _send(ws, message) {
    if (!ws || !ws.isOpen) return false;
    try {
      return ws.sendText(JSON.stringify(message));
    } catch (_) {
      return false;
    }
  }

  _getServerOrigin() {
    try {
      return new URL(String(this.getServerUrl())).origin;
    } catch (_) {
      return '';
    }
  }

  _isTargetOriginTrusted(origin, tlsInsecureSkipVerify) {
    if (!this.preferencesStore || typeof this.preferencesStore.getTrustedTunnelEntry !== 'function') {
      return false;
    }
    const serverOrigin = this._getServerOrigin();
    let entry = null;
    try {
      entry = this.preferencesStore.getTrustedTunnelEntry(origin, serverOrigin);
    } catch (_) {
      entry = null;
    }
    if (!entry) return false;
    if (!tlsInsecureSkipVerify) {
      return entry.tlsMode === 'strict' || entry.tlsMode === 'insecure-allowed'
        || (!entry.tlsMode && (entry.allowInsecureTls === true || entry.allowInsecureTls === false));
    }
    if (entry.tlsMode === 'insecure-allowed') return true;
    if (entry.tlsMode === 'strict') return false;
    return entry.allowInsecureTls === true;
  }

  _grantTrustedTargetOrigin(origin, tlsInsecureSkipVerify, serverOrigin) {
    if (!this.preferencesStore || typeof this.preferencesStore.grantTrustedTunnelOrigin !== 'function') {
      return;
    }
    try {
      this.preferencesStore.grantTrustedTunnelOrigin(origin, {
        serverOrigin: serverOrigin || this._getServerOrigin(),
        tlsMode: tlsInsecureSkipVerify ? 'insecure-allowed' : 'strict',
        allowInsecureTls: Boolean(tlsInsecureSkipVerify),
      });
    } catch (_) {
      // Persistence failure must not crash the tunnel; still respect this explicit approval.
    }
  }

  async _detectLoopbackTarget(target) {
    const hostname = normalizeHostnameForPolicy(target.hostname);
    if (!hostname) return false;
    if (isLoopbackHostname(hostname)) return true;
    if (net.isIP(hostname) !== 0) return false;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(false), LOOPBACK_LOOKUP_TIMEOUT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
      try {
        this.lookupImpl(hostname, { all: true }, (err, addresses) => {
          if (err) {
            finish(false);
            return;
          }
          const list = Array.isArray(addresses) ? addresses : (addresses ? [addresses] : []);
          for (const item of list) {
            const address = typeof item === 'string' ? item : (item && item.address);
            if (typeof address === 'string' && isLoopbackIp(address)) {
              finish(true);
              return;
            }
          }
          finish(false);
        });
      } catch (_) {
        finish(false);
      }
    });
  }

  resetAuthorizationState(serverOrigin) {
    this._authGeneration += 1;
    const targetServer = (() => {
      try {
        if (typeof serverOrigin === 'string' && serverOrigin.trim()) {
          return new URL(serverOrigin.trim()).origin;
        }
      } catch (_) {
        // fall through to current enterprise server origin
      }
      return this._getServerOrigin();
    })();
    if (this.preferencesStore && typeof this.preferencesStore.clearTrustedTunnelOrigins === 'function') {
      try {
        this.preferencesStore.clearTrustedTunnelOrigins(targetServer);
      } catch (_) {
        // Best-effort reset
      }
    }
    this.clearAuthorizationCooldowns(targetServer);
  }

  clearAuthorizationCooldowns(serverOrigin) {
    const targetServer = typeof serverOrigin === 'string' && serverOrigin
      ? serverOrigin
      : this._getServerOrigin();
    for (const key of Array.from(this._denyCooldowns.keys())) {
      if (!targetServer || key.startsWith(`${targetServer}|`)) {
        this._denyCooldowns.delete(key);
      }
    }
    if (!targetServer) {
      this._serverDenyHistory.clear();
      this._serverDenyCooldowns.clear();
      return;
    }
    this._serverDenyHistory.delete(targetServer);
    this._serverDenyCooldowns.delete(targetServer);
  }

  _recordDenyCooldown(cooldownKey, nowMs) {
    if (!this._denyCooldowns.has(cooldownKey) && this._denyCooldowns.size >= this.maxDenyCooldowns) {
      for (const [key, until] of Array.from(this._denyCooldowns.entries())) {
        if (until <= nowMs) this._denyCooldowns.delete(key);
      }
      while (this._denyCooldowns.size >= this.maxDenyCooldowns) {
        const oldest = this._denyCooldowns.keys().next().value;
        if (oldest === undefined) break;
        this._denyCooldowns.delete(oldest);
      }
    }
    this._denyCooldowns.set(cooldownKey, nowMs + this.denyCooldownMs);
  }

  _recordServerDeny(serverOrigin, nowMs) {
    const cutoff = nowMs - this.serverDenyWindowMs;
    const previous = this._serverDenyHistory.get(serverOrigin) || [];
    const history = previous.filter((timestamp) => timestamp > cutoff);
    history.push(nowMs);
    if (history.length >= this.serverDenyThreshold) {
      this._serverDenyHistory.delete(serverOrigin);
      this._serverDenyCooldowns.set(serverOrigin, nowMs + this.serverDenyCooldownMs);
      if (this._serverDenyCooldowns.size > this.maxDenyCooldowns) {
        for (const [origin, until] of Array.from(this._serverDenyCooldowns.entries())) {
          if (until <= nowMs) this._serverDenyCooldowns.delete(origin);
        }
        while (this._serverDenyCooldowns.size > this.maxDenyCooldowns) {
          const oldest = this._serverDenyCooldowns.keys().next().value;
          if (oldest === undefined) break;
          this._serverDenyCooldowns.delete(oldest);
        }
      }
      return;
    }
    this._serverDenyHistory.delete(serverOrigin);
    this._serverDenyHistory.set(serverOrigin, history);
    if (this._serverDenyHistory.size > this.maxDenyCooldowns) {
      for (const [origin, entries] of Array.from(this._serverDenyHistory.entries())) {
        const fresh = entries.filter((timestamp) => timestamp > cutoff);
        if (fresh.length === 0) this._serverDenyHistory.delete(origin);
        else if (fresh.length !== entries.length) this._serverDenyHistory.set(origin, fresh);
      }
      while (this._serverDenyHistory.size > this.maxDenyCooldowns) {
        const oldest = this._serverDenyHistory.keys().next().value;
        if (oldest === undefined) break;
        this._serverDenyHistory.delete(oldest);
      }
    }
  }

  async _authorizeTargetOrigin({ target, tlsInsecureSkipVerify }) {
    const origin = target.origin;
    const insecure = tlsInsecureSkipVerify === true;
    const tlsMode = insecure ? 'insecure-allowed' : 'strict';
    const serverOrigin = this._getServerOrigin();
    if (this._isTargetOriginTrusted(origin, insecure)) return true;

    const cooldownKey = `${serverOrigin}|${origin}|${tlsMode}`;
    const nowMs = this.now();
    const serverDeniedUntil = this._serverDenyCooldowns.get(serverOrigin);
    if (serverDeniedUntil !== undefined) {
      if (nowMs < serverDeniedUntil) return false;
      this._serverDenyCooldowns.delete(serverOrigin);
    }
    const deniedUntil = this._denyCooldowns.get(cooldownKey);
    if (deniedUntil !== undefined) {
      if (nowMs < deniedUntil) return false;
      this._denyCooldowns.delete(cooldownKey);
    }

    const promptKey = `${serverOrigin}|${origin}|${tlsMode}`;
    let pending = this._inflightOriginPrompts.get(promptKey);
    if (!pending) {
      pending = (async () => {
        if (typeof this.authorizeTargetOrigin !== 'function') {
          if (this.allowUnpromptedTargetsForTest === true) {
            this._grantTrustedTargetOrigin(origin, insecure, serverOrigin);
            return true;
          }
          const denyNow = this.now();
          this._recordDenyCooldown(cooldownKey, denyNow);
          this._recordServerDeny(serverOrigin, denyNow);
          return false;
        }
        const isLoopback = await this._detectLoopbackTarget(target);
        const promptGen = this._authGeneration;
        let timedOut = false;
        let result = null;
        let timer = null;
        try {
          result = await Promise.race([
            Promise.resolve(this.authorizeTargetOrigin({
              origin,
              url: target.toString(),
              tlsInsecureSkipVerify: insecure,
              tlsMode,
              serverOrigin,
              isLoopback,
            })),
            new Promise((resolve) => {
              timer = setTimeout(() => {
                timedOut = true;
                resolve({ allowed: false, timedOut: true });
              }, this.authorizeTimeoutMs);
              if (timer && typeof timer.unref === 'function') timer.unref();
            }),
          ]);
        } catch (_) {
          result = { allowed: false };
        } finally {
          if (timer) clearTimeout(timer);
        }
        const allowed = !timedOut
          && promptGen === this._authGeneration
          && Boolean(result && result.allowed);
        if (!allowed) {
          const denyNow = this.now();
          this._recordDenyCooldown(cooldownKey, denyNow);
          this._recordServerDeny(serverOrigin, denyNow);
          return false;
        }
        this._denyCooldowns.delete(cooldownKey);
        this._grantTrustedTargetOrigin(origin, insecure, serverOrigin);
        return true;
      })();
      this._inflightOriginPrompts.set(promptKey, pending);
      const cleanup = () => {
        if (this._inflightOriginPrompts.get(promptKey) === pending) {
          this._inflightOriginPrompts.delete(promptKey);
        }
      };
      pending.then(cleanup, cleanup);
    }
    return pending;
  }

  _createSafeLookup() {
    const lookupImpl = this.lookupImpl;
    return (hostname, lookupOptions, callback) => {
      const wantsAll = Boolean(lookupOptions && lookupOptions.all);
      const requestedFamily = lookupOptions && (lookupOptions.family === 4 || lookupOptions.family === 6)
        ? lookupOptions.family
        : 0;
      const invocationOptions = { all: true };
      if (requestedFamily) invocationOptions.family = requestedFamily;
      if (lookupOptions && lookupOptions.hints !== undefined) invocationOptions.hints = lookupOptions.hints;
      try {
        lookupImpl(hostname, invocationOptions, (err, addresses, maybeFamily) => {
          if (err) {
            callback(err);
            return;
          }
          let list = [];
          if (Array.isArray(addresses)) {
            list = addresses.map((item) => {
              if (typeof item === 'string') {
                return { address: item, family: net.isIP(item) || 4 };
              }
              const address = item && typeof item.address === 'string' ? item.address : '';
              return { address, family: item && item.family ? item.family : (net.isIP(address) || 4) };
            });
          } else if (typeof addresses === 'string') {
            list = [{
              address: addresses,
              family: maybeFamily || net.isIP(addresses) || 4,
            }];
          }
          if (list.length === 0 || list.some((item) => !item.address)) {
            const emptyError = new Error('Target DNS resolution returned no usable address');
            emptyError.code = 'dns_resolution_failed';
            callback(emptyError);
            return;
          }
          for (const item of list) {
            if (isBlockedTunnelIp(item.address)) {
              const blockedError = new Error('Target DNS resolved to a blocked address');
              blockedError.code = 'blocked_target_address';
              callback(blockedError);
              return;
            }
          }
          if (wantsAll) {
            callback(null, list);
            return;
          }
          callback(null, list[0].address, list[0].family);
        });
      } catch (error) {
        callback(error);
      }
    };
  }

  _handleMessage(ws, message) {
    if (!message || message.type !== 'text') return;
    let parsed;
    try {
      parsed = JSON.parse(message.data.toString('utf8'));
    } catch (_) {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const type = parsed.type;
    if (type === 'req_start') this._handleReqStart(ws, parsed);
    else if (type === 'req_body') this._handleReqBody(ws, parsed);
    else if (type === 'req_end') this._handleReqEnd(ws, parsed);
    else if (type === 'req_abort') this._abortRequest(parsed.requestId);
  }

  _handleReqStart(ws, message) {
    const requestId = message.requestId;
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) return;
    const sendError = (code, text) => this._send(ws, {
      type: 'res_error',
      requestId,
      code,
      message: text,
    });
    if (this.requests.has(requestId)) {
      sendError('duplicate_request', 'Duplicate request identifier');
      return;
    }
    if (!isAllowedTargetProtocol(message.url)) {
      sendError('invalid_url', 'Only http and https target URLs are allowed');
      return;
    }
    let target;
    try {
      target = new URL(message.url);
    } catch (_) {
      sendError('invalid_url', 'Invalid target URL');
      return;
    }
    if (!target.hostname) {
      sendError('invalid_url', 'Target URL has no hostname');
      return;
    }
    if (target.username || target.password) {
      sendError('blocked_target_address', 'Target URL credentials are not allowed');
      return;
    }
    const rawTargetHost = stripIpBrackets(target.hostname);
    if (isBlockedMetadataHostname(rawTargetHost)) {
      sendError('blocked_target_address', 'Target host is blocked');
      return;
    }
    const literalHost = stripIpZone(rawTargetHost);
    if (net.isIP(literalHost) !== 0 && isBlockedTunnelIp(literalHost)) {
      sendError('blocked_target_address', 'Target address is blocked');
      return;
    }
    if (typeof message.method !== 'string' || !/^[A-Za-z]+$/u.test(message.method)) {
      sendError('invalid_request', 'Invalid HTTP method');
      return;
    }
    const rawHeaders = message.headers;
    if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
      sendError('invalid_headers', 'Invalid request headers');
      return;
    }
    const entries = Object.entries(rawHeaders);
    if (entries.length > MAX_HEADER_COUNT) {
      sendError('invalid_headers', 'Too many request headers');
      return;
    }
    let headerBytes = 0;
    for (const [name, value] of entries) {
      if (typeof value !== 'string') {
        sendError('invalid_headers', 'Invalid request header value');
        return;
      }
      headerBytes += name.length + value.length;
    }
    if (headerBytes > MAX_HEADER_BYTES) {
      sendError('invalid_headers', 'Request headers exceed size limit');
      return;
    }
    if (this.requests.size >= this.maxConcurrentRequests) {
      sendError('too_many_requests', 'Too many concurrent local model requests');
      return;
    }

    const method = message.method.toUpperCase();
    const headers = sanitizeForwardHeaders(rawHeaders);
    const state = {
      requestId,
      ws,
      target,
      rawTargetHost,
      method,
      headers,
      tlsInsecureSkipVerify: message.tlsInsecureSkipVerify === true,
      controller: new AbortController(),
      request: null,
      response: null,
      stream: null,
      agent: null,
      onAbort: null,
      drainSocket: null,
      drainListener: null,
      bodyBytes: 0,
      pendingBodyChunks: [],
      authorizing: true,
      ended: false,
      closed: false,
    };
    this.requests.set(requestId, state);

    this._authorizeTargetOrigin({
      target,
      tlsInsecureSkipVerify: state.tlsInsecureSkipVerify,
    }).then((allowed) => {
      if (state.closed) return;
      state.authorizing = false;
      if (state.aborted) {
        this._finishState(state);
        return;
      }
      if (!allowed) {
        this._failRequest(state, 'tunnel_target_denied', 'User denied local model tunnel target origin');
        return;
      }
      this._startUpstreamRequest(state);
    }, (error) => {
      if (state.closed) return;
      state.authorizing = false;
      this._failRequest(
        state,
        'tunnel_authorization_failed',
        error && error.message ? error.message : 'Target authorization failed',
      );
    });
  }

  _startUpstreamRequest(state) {
    if (state.closed || state.aborted) return;
    const target = state.target;
    const options = {
      protocol: target.protocol,
      hostname: state.rawTargetHost,
      port: target.port ? Number(target.port) : (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: state.method,
      headers: state.headers,
      lookup: this._createSafeLookup(),
    };
    if (target.protocol === 'https:') {
      if (net.isIP(stripIpZone(state.rawTargetHost)) === 0) {
        options.servername = state.rawTargetHost;
      }
      if (state.tlsInsecureSkipVerify === true) {
        // Per-request agent only; the process-wide TLS environment stays untouched.
        state.agent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });
        options.agent = state.agent;
      } else {
        options.rejectUnauthorized = true;
      }
    }

    const transport = target.protocol === 'https:' ? https : http;
    let request;
    try {
      request = transport.request(options, (response) => {
        this._handleUpstreamResponse(state, response);
      });
    } catch (error) {
      this._failRequest(state, 'upstream_request_failed', error && error.message ? error.message : 'Upstream request failed');
      return;
    }
    state.request = request;
    request.on('error', (error) => {
      if (state.closed || state.aborted) return;
      const code = error && error.code ? error.code : 'upstream_error';
      this._failRequest(state, code, 'Upstream request failed');
    });
    state.onAbort = () => { this._destroyUpstream(state); this._finishState(state); };
    state.controller.signal.addEventListener('abort', state.onAbort, { once: true });

    const pendingChunks = state.pendingBodyChunks;
    state.pendingBodyChunks = [];
    for (const chunk of pendingChunks) {
      if (state.closed || state.aborted) return;
      if (!state.request || state.request.destroyed) return;
      try {
        state.request.write(chunk);
      } catch (error) {
        this._failRequest(state, 'upstream_write_failed', error && error.message ? error.message : 'Failed to write request body');
        return;
      }
    }
    if (state.ended && state.request && !state.request.destroyed) {
      try {
        state.request.end();
      } catch (error) {
        this._failRequest(state, 'upstream_write_failed', error && error.message ? error.message : 'Failed to finish request body');
      }
    }
  }

  _handleReqBody(ws, message) {
    const state = this.requests.get(message.requestId);
    if (!state || state.closed || state.ended) return;
    if (typeof message.data !== 'string') return;
    const chunk = Buffer.from(message.data, 'base64');
    state.bodyBytes += chunk.length;
    if (state.bodyBytes > this.maxRequestBodyBytes) {
      this._failRequest(state, 'request_too_large', 'Request body exceeded size limit');
      return;
    }
    if (state.authorizing) {
      state.pendingBodyChunks.push(chunk);
      return;
    }
    if (!state.request || state.request.destroyed) return;
    try {
      state.request.write(chunk);
    } catch (error) {
      this._failRequest(state, 'upstream_write_failed', error && error.message ? error.message : 'Failed to write request body');
    }
  }

  _handleReqEnd(ws, message) {
    const state = this.requests.get(message.requestId);
    if (!state || state.closed || state.ended) return;
    state.ended = true;
    if (state.authorizing) return;
    if (!state.request || state.request.destroyed) return;
    try {
      state.request.end();
    } catch (error) {
      this._failRequest(state, 'upstream_write_failed', error && error.message ? error.message : 'Failed to finish request body');
    }
  }

  _handleUpstreamResponse(state, response) {
    if (state.closed) {
      try { response.destroy(); } catch (_) { /* ignore */ }
      return;
    }
    state.response = response;
    const { stream, decoded } = decodedStreamFor(response);
    state.stream = stream;
    const headers = filterResponseHeaders(response.headers, decoded);
    this._send(state.ws, {
      type: 'res_head',
      requestId: state.requestId,
      status: response.statusCode || 502,
      statusText: response.statusMessage || '',
      headers,
    });
    stream.on('data', (chunk) => {
      if (state.closed) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let backpressured = false;
      for (let offset = 0; offset < data.length; offset += MAX_TUNNEL_CHUNK_BYTES) {
        if (state.closed) return;
        const piece = data.subarray(offset, offset + MAX_TUNNEL_CHUNK_BYTES);
        const sent = this._send(state.ws, {
          type: 'res_chunk',
          requestId: state.requestId,
          data: piece.toString('base64'),
        });
        if (sent === false && state.ws && state.ws.isOpen) {
          backpressured = true;
        }
      }
      if (backpressured) {
        this._pauseStreamForBackpressure(state, stream);
      }
    });
    stream.on('end', () => {
      if (state.closed) return;
      this._finishState(state);
      this._send(state.ws, { type: 'res_end', requestId: state.requestId });
    });
    stream.on('error', (error) => {
      if (state.closed) return;
      this._failRequest(state, 'upstream_stream_error', error && error.message ? error.message : 'Upstream stream error');
    });
    response.on('aborted', () => {
      if (state.closed) return;
      this._failRequest(state, 'upstream_aborted', 'Upstream response aborted');
    });
    response.on('error', (error) => {
      if (state.closed) return;
      this._failRequest(state, 'upstream_response_error', error && error.message ? error.message : 'Upstream response error');
    });
  }

  _pauseStreamForBackpressure(state, stream) {
    if (state.closed || state.drainListener) return;
    const ws = state.ws;
    const socket = ws && ws.socket;
    if (!socket || typeof socket.once !== 'function') return;
    try {
      stream.pause();
    } catch (_) {
      // Ignore pause failures on already-closed streams
    }
    const onDrain = () => {
      state.drainListener = null;
      state.drainSocket = null;
      if (state.closed) return;
      try {
        stream.resume();
      } catch (_) {
        // Ignore resume failures
      }
    };
    state.drainSocket = socket;
    state.drainListener = onDrain;
    socket.once('drain', onDrain);
  }

  _detachDrainListener(state) {
    if (state.drainSocket && state.drainListener) {
      try {
        state.drainSocket.removeListener('drain', state.drainListener);
      } catch (_) {
        // Ignore listener cleanup errors
      }
    }
    state.drainSocket = null;
    state.drainListener = null;
  }

  _destroyUpstream(state) {
    this._detachDrainListener(state);
    try {
      if (state.stream && state.stream !== state.response && typeof state.stream.destroy === 'function') {
        state.stream.destroy();
      }
    } catch (_) { /* ignore */ }
    try {
      if (state.response && !state.response.destroyed) state.response.destroy();
    } catch (_) { /* ignore */ }
    try {
      if (state.request && !state.request.destroyed) state.request.destroy();
    } catch (_) { /* ignore */ }
  }

  _finishState(state) {
    if (state.closed) return;
    state.closed = true;
    this._detachDrainListener(state);
    if (state.onAbort) {
      state.controller.signal.removeEventListener('abort', state.onAbort);
      state.onAbort = null;
    }
    if (this.requests.get(state.requestId) === state) {
      this.requests.delete(state.requestId);
    }
    if (state.agent) {
      const agent = state.agent;
      state.agent = null;
      try {
        if (typeof agent.destroy === 'function') agent.destroy();
        else agent.terminate();
      } catch (_) { /* ignore */ }
    }
  }

  _failRequest(state, code, text) {
    if (state.closed) return;
    this._destroyUpstream(state);
    this._finishState(state);
    this._send(state.ws, {
      type: 'res_error',
      requestId: state.requestId,
      code,
      message: text,
    });
  }

  _abortRequest(requestId) {
    if (typeof requestId !== 'string') return;
    const state = this.requests.get(requestId);
    if (!state) return;
    state.aborted = true;
    if (state.authorizing) {
      this._destroyUpstream(state);
      this._finishState(state);
      return;
    }
    try {
      state.controller.abort();
    } catch (_) { /* abort listener cleans up */ }
  }

  _abortAllRequests() {
    const states = Array.from(this.requests.values());
    for (const state of states) {
      state.aborted = true;
      try {
        state.controller.abort();
      } catch (_) { /* ignore */ }
      this._destroyUpstream(state);
      this._finishState(state);
    }
    this.requests.clear();
  }
}

module.exports = {
  HOP_BY_HOP_HEADERS,
  DEFAULT_AUTHORIZE_TIMEOUT_MS,
  DENY_COOLDOWN_MS,
  LocalLlmTunnelClient,
  buildTunnelUrl,
  filterResponseHeaders,
  isAllowedTargetProtocol,
  isBlockedMetadataHostname,
  isBlockedTunnelIp,
  isLoopbackHostname,
  isLoopbackIp,
  sanitizeForwardHeaders,
};
