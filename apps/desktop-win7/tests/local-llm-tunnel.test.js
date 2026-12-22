'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  LocalLlmTunnelClient,
  buildTunnelUrl,
  filterResponseHeaders,
  isAllowedTargetProtocol,
  isBlockedMetadataHostname,
  isBlockedTunnelIp,
  sanitizeForwardHeaders,
} = require('../src/local-llm-tunnel');
const { UserPreferencesStore } = require('../src/config-loader');
const {
  computeWebSocketAccept,
  encodeClientFrame,
  WS_GUID,
  WebSocketClient,
} = require('../src/local-llm-ws');

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function encodeServerFrame(opcode, payload, options = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const fin = options.fin !== false;
  let headerLength = 2;
  if (data.length >= 126 && data.length <= 0xffff) headerLength = 4;
  else if (data.length > 0xffff) headerLength = 10;
  const frame = Buffer.allocUnsafe(headerLength + data.length);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (data.length < 126) {
    frame[1] = data.length;
  } else if (data.length <= 0xffff) {
    frame[1] = 126;
    frame.writeUInt16BE(data.length, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(data.length), 2);
  }
  data.copy(frame, headerLength);
  return frame;
}

async function startMockTunnelServer(options = {}) {
  const connections = [];
  const state = { pingCount: 0, messages: [] };
  const server = http.createServer((request, response) => {
    request.resume();
    response.writeHead(404);
    response.end();
  });
  server.on('upgrade', (request, socket) => {
    const key = request.headers['sec-websocket-key'];
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${computeWebSocketAccept(String(key))}`,
      '',
      '',
    ].join('\r\n'));
    const connection = { socket, buffer: Buffer.alloc(0), closed: false };
    connections.push(connection);
    if (typeof options.onConnection === 'function') options.onConnection(connection);
    socket.on('data', (chunk) => {
      connection.buffer = Buffer.concat([connection.buffer, chunk]);
      drain(connection);
    });
    socket.on('close', () => { connection.closed = true; });
    socket.on('error', () => {});
  });

  function handleFrame(connection, opcode, payload) {
    if (opcode === 0x9) {
      state.pingCount += 1;
      if (options.respondToPing !== false) connection.socket.write(encodeServerFrame(0xa, payload));
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x8) {
      try { connection.socket.end(); } catch (_) { /* ignore */ }
      return;
    }
    if (opcode === 0x1) {
      let message;
      try { message = JSON.parse(payload.toString('utf8')); } catch (_) { return; }
      state.messages.push(message);
      if (typeof options.onMessage === 'function') options.onMessage(connection, message);
    }
  }

  function drain(connection) {
    while (connection.buffer.length >= 2) {
      const first = connection.buffer[0];
      const second = connection.buffer[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (connection.buffer.length < 4) return;
        length = connection.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (connection.buffer.length < 10) return;
        length = Number(connection.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (connection.buffer.length < offset + 4) return;
        mask = connection.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (connection.buffer.length < offset + length) return;
      const payload = Buffer.allocUnsafe(length);
      if (mask) {
        for (let i = 0; i < length; i += 1) payload[i] = connection.buffer[offset + i] ^ mask[i & 3];
      } else {
        connection.buffer.copy(payload, 0, offset, offset + length);
      }
      connection.buffer = connection.buffer.subarray(offset + length);
      handleFrame(connection, opcode, payload);
    }
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    server,
    state,
    connections,
    origin: `http://127.0.0.1:${address.port}`,
    sendText(connection, message) {
      connection.socket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify(message), 'utf8')));
    },
    async close() {
      for (const connection of connections) {
        if (!connection.closed) {
          try { connection.socket.destroy(); } catch (_) { /* ignore */ }
        }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('target URL protocol whitelist accepts only http and https', () => {
  assert.equal(isAllowedTargetProtocol('http://127.0.0.1:11434/v1/chat/completions'), true);
  assert.equal(isAllowedTargetProtocol('https://api.example.test/v1/models'), true);
  for (const blocked of [
    'file:///etc/passwd',
    'ftp://example.test/model',
    'data:text/plain,hello',
    'javascript:alert(1)',
    'ws://example.test/socket',
    'not a url',
  ]) {
    assert.equal(isAllowedTargetProtocol(blocked), false, blocked);
  }
});

test('forward header sanitization strips hop-by-hop, connection-named, and host headers while keeping API keys', () => {
  const sanitized = sanitizeForwardHeaders({
    Host: 'evil.internal',
    Connection: 'keep-alive, X-Custom-Hop',
    'X-Custom-Hop': 'drop-me',
    'Keep-Alive': 'timeout=5',
    'Transfer-Encoding': 'chunked',
    Upgrade: 'websocket',
    Authorization: 'Bearer real-key',
    'x-api-key': 'real-api-key',
    'Content-Type': 'application/json',
  });
  assert.deepEqual(sanitized, {
    authorization: 'Bearer real-key',
    'x-api-key': 'real-api-key',
    'content-type': 'application/json',
  });
});

test('response header filtering removes framing and decoded encoding headers', () => {
  const filtered = filterResponseHeaders(
    {
      connection: 'close, X-Hop',
      'x-hop': 'drop',
      'transfer-encoding': 'chunked',
      'content-encoding': 'gzip',
      'content-length': '123',
      'content-type': 'text/event-stream',
      'x-multi': ['a', 'b'],
    },
    true,
  );
  assert.deepEqual(filtered, {
    'content-type': 'text/event-stream',
    'x-multi': 'a, b',
  });
});

test('tunnel URL maps enterprise http/https origins to ws/wss tunnel path', () => {
  assert.equal(buildTunnelUrl('https://harness.jz').toString(), 'wss://harness.jz/app/__local-llm-tunnel');
  assert.equal(buildTunnelUrl('http://127.0.0.1:18088').toString(), 'ws://127.0.0.1:18088/app/__local-llm-tunnel');
});

test('client frame encoding is masked, sized, and handshake accept matches RFC 6455', () => {
  assert.equal(computeWebSocketAccept('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  assert.equal(WS_GUID, '258EAFA5-E914-47DA-95CA-C5AB0DC85B11');
  const frame = encodeClientFrame(0x1, Buffer.from('hello'));
  assert.equal(frame[0], 0x81);
  assert.equal(frame[1] & 0x80, 0x80);
  assert.equal(frame[1] & 0x7f, 5);
  assert.equal(frame.length, 2 + 4 + 5);
});

test('heartbeat refreshes lastActivityAt and keeps a healthy streaming tunnel alive across ping intervals', async () => {
  const mock = await startMockTunnelServer();
  const chunks = ['data: one\n\n', 'data: two\n\n', 'data: three\n\n', 'data: four\n\n',
    'data: five\n\n', 'data: six\n\n', 'data: seven\n\n', 'data: eight\n\n'];
  const upstream = http.createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    let index = 0;
    const timer = setInterval(() => {
      if (index < chunks.length) {
        response.write(chunks[index]);
        index += 1;
        return;
      }
      clearInterval(timer);
      response.end();
    }, 45);
    response.on('close', () => { clearInterval(timer); });
  });
  const upstreamSockets = new Set();
  upstream.on('connection', (socket) => {
    upstreamSockets.add(socket);
    socket.once('close', () => { upstreamSockets.delete(socket); });
  });
  await new Promise((resolve) => { upstream.listen(0, '127.0.0.1', resolve); });
  const upstreamPort = upstream.address().port;
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    authorizeTargetOrigin: async () => ({ allowed: true }),
    pingIntervalMs: 40,
    pongTimeoutMs: 110,
    minReconnectDelayMs: 10,
    maxReconnectDelayMs: 20,
    autoReconnect: true,
  });
  let connected = 0;
  let disconnected = 0;
  client.on('connected', () => { connected += 1; });
  client.on('disconnected', () => { disconnected += 1; });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    const baseline = client.lastActivityAt;
    const startedAt = Date.now();
    mock.sendText(connection, {
      type: 'req_start',
      requestId: 'stream-1',
      url: `http://127.0.0.1:${upstreamPort}/slow`,
      method: 'GET',
      headers: {},
      tlsInsecureSkipVerify: false,
      hasBody: false,
    });
    mock.sendText(connection, { type: 'req_end', requestId: 'stream-1' });
    await waitFor(
      () => mock.state.messages.some(message => message.type === 'res_end' && message.requestId === 'stream-1'),
      3000,
      'stream completion',
    );
    const elapsed = Date.now() - startedAt;
    const received = mock.state.messages
      .filter(message => message.type === 'res_chunk' && message.requestId === 'stream-1')
      .map(message => Buffer.from(message.data, 'base64').toString('utf8'))
      .join('');
    assert.ok(elapsed >= 220, `expected stream to span more than 220ms, got ${elapsed}ms`);
    assert.ok(mock.state.pingCount >= 5, `expected at least 5 ping frames, got ${mock.state.pingCount}`);
    assert.ok(client.lastActivityAt > baseline, 'expected pong/data frames to refresh lastActivityAt');
    assert.equal(received, chunks.join(''));
    assert.equal(disconnected, 0);
    assert.equal(connected, 1);
    assert.equal(mock.connections.length, 1);
  } finally {
    client.stop();
    for (const socket of upstreamSockets) socket.destroy();
    await new Promise((resolve) => upstream.close(resolve));
    await mock.close();
  }
});

test('heartbeat terminates and reconnects when the peer stops answering pings', async () => {
  const mock = await startMockTunnelServer({ respondToPing: false });
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    authorizeTargetOrigin: async () => ({ allowed: true }),
    pingIntervalMs: 30,
    pongTimeoutMs: 80,
    minReconnectDelayMs: 20,
    maxReconnectDelayMs: 40,
    autoReconnect: true,
  });
  let disconnected = 0;
  client.on('disconnected', () => { disconnected += 1; });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    await waitFor(() => disconnected >= 1, 2000, 'heartbeat timeout disconnect');
    await waitFor(() => mock.connections.length >= 2 && client.connected, 2000, 'reconnect after timeout');
    assert.ok(disconnected >= 1);
    assert.ok(mock.connections.length >= 2);
  } finally {
    client.stop();
    await mock.close();
  }
});

test('client rejects fragmented and oversized control frames per RFC 6455', async () => {
  for (const sendInvalidFrame of [
    connection => connection.socket.write(encodeServerFrame(0x9, Buffer.alloc(0), { fin: false })),
    connection => connection.socket.write(encodeServerFrame(0x9, Buffer.alloc(126))),
  ]) {
    const mock = await startMockTunnelServer({
      onConnection: (connection) => {
        setTimeout(() => { sendInvalidFrame(connection); }, 10);
      },
    });
    const errors = [];
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    const client = new WebSocketClient(mock.origin.replace(/^http/, 'ws'), {
      onError: (error) => { errors.push(error); },
      onClose: () => { resolveClosed(); },
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error('tunnel open timeout')); }, 1000);
        client.onOpen = () => { clearTimeout(timer); resolve(); };
        client.connect();
      });
      await Promise.race([
        closed,
        delay(1000).then(() => { throw new Error('tunnel close timeout'); }),
      ]);
      assert.ok(errors.some(error => String(error.message).includes('invalid control frame')));
    } finally {
      client.terminate();
      await mock.close();
    }
  }
});

function createMemoryPreferencesStore() {
  const entries = new Map();
  return {
    getTrustedTunnelEntry(origin, serverOrigin) {
      const key = `${serverOrigin || ''}|${origin}`;
      const entry = entries.get(key);
      return entry ? Object.assign({}, entry) : null;
    },
    grantTrustedTunnelOrigin(origin, options = {}) {
      const serverOrigin = options.serverOrigin || '';
      const key = `${serverOrigin}|${origin}`;
      const tlsMode = options.tlsMode === 'insecure-allowed' || options.tlsMode === 'strict'
        ? options.tlsMode
        : (options.allowInsecureTls ? 'insecure-allowed' : 'strict');
      const entry = {
        origin,
        tlsMode,
        grantedAt: Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now(),
      };
      entries.set(key, entry);
      return Object.assign({}, entry);
    },
    revokeTrustedTunnelOrigin(origin, serverOrigin) {
      const key = `${serverOrigin || ''}|${origin}`;
      return entries.delete(key);
    },
    clearTrustedTunnelOrigins(serverOrigin) {
      let removed = false;
      for (const key of Array.from(entries.keys())) {
        if (!serverOrigin || key.startsWith(`${serverOrigin}|`)) {
          entries.delete(key);
          removed = true;
        }
      }
      return removed;
    },
  };
}

async function startTestUpstream(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    async close() {
      for (const socket of sockets) {
        try { socket.destroy(); } catch (_) { /* ignore */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function sendTunnelRequest(mock, connection, request) {
  mock.sendText(connection, Object.assign({
    type: 'req_start',
    method: 'GET',
    headers: {},
    tlsInsecureSkipVerify: false,
    hasBody: false,
  }, request));
  mock.sendText(connection, { type: 'req_end', requestId: request.requestId });
}

test('tunnel IP guard blocks metadata/link-local/unspecified/multicast while allowing private LAN ranges', () => {
  for (const blocked of [
    '169.254.169.254',
    '169.254.0.1',
    '0.0.0.0',
    '0.1.2.3',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    'fe80::1',
    'febf::1',
    'ff02::1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:0.0.0.0',
  ]) {
    assert.equal(isBlockedTunnelIp(blocked), true, `expected ${blocked} to be blocked`);
  }
  for (const allowed of [
    '10.0.0.5',
    '10.255.255.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    '203.0.113.10',
  ]) {
    assert.equal(isBlockedTunnelIp(allowed), false, `expected ${allowed} to remain permitted`);
  }
  assert.equal(isBlockedMetadataHostname('metadata.google.internal'), true);
  assert.equal(isBlockedMetadataHostname('metadata.google.internal.'), true);
  assert.equal(isBlockedMetadataHostname('instance-data'), true);
  assert.equal(isBlockedMetadataHostname('192.168.1.50'), false);
});

test('tunnel hard-rejects cloud metadata, link-local and credential-bearing targets before prompting', async () => {
  const mock = await startMockTunnelServer();
  const authorizerCalls = [];
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: createMemoryPreferencesStore(),
    authorizeTargetOrigin: async (request) => {
      authorizerCalls.push(request);
      return { allowed: true };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    const urls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
      'http://[fe80::1]/',
      'http://0.0.0.0:8080/',
      'http://[::]/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://instance-data/latest/meta-data/',
      'http://user:password@127.0.0.1:11434/',
    ];
    for (let i = 0; i < urls.length; i += 1) {
      await sendTunnelRequest(mock, connection, { requestId: `blocked-${i}`, url: urls[i] });
    }
    for (let i = 0; i < urls.length; i += 1) {
      await waitFor(
        () => mock.state.messages.some(
          (message) => message.type === 'res_error'
            && message.requestId === `blocked-${i}`
            && message.code === 'blocked_target_address',
        ),
        3000,
        `blocked error ${i}`,
      );
    }
    assert.equal(authorizerCalls.length, 0, 'hard-blocked targets must not trigger authorization prompts');
  } finally {
    client.stop();
    await mock.close();
  }
});

test('tunnel DNS rebinding check blocks resolved metadata IP and binds connections to validated lookup result', async () => {
  const mock = await startMockTunnelServer();
  const lookupCalls = [];
  const prefs = createMemoryPreferencesStore();
  prefs.grantTrustedTunnelOrigin('http://model.intranet.test:11434', { serverOrigin: mock.origin, tlsMode: 'strict', now: 1 });
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: prefs,
    authorizeTargetOrigin: async () => ({ allowed: true }),
    lookupImpl: (hostname, options, callback) => {
      lookupCalls.push({ hostname, options });
      if (hostname === 'rebind.example.test') {
        callback(null, [
          { address: '127.0.0.1', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ]);
        return;
      }
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
    },
  });
  const upstream = await startTestUpstream((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, host: request.headers.host }));
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, {
      requestId: 'rebind-1',
      url: 'http://rebind.example.test:11434/v1/models',
    });
    await waitFor(
      () => mock.state.messages.some(
        (message) => message.type === 'res_error'
          && message.requestId === 'rebind-1'
          && message.code === 'blocked_target_address',
      ),
      3000,
      'DNS rebinding block',
    );
    assert.ok(lookupCalls.some((call) => call.hostname === 'rebind.example.test' && call.options.all === true));

    const safeOrigin = `http://model.intranet.test:${upstream.port}`;
    prefs.grantTrustedTunnelOrigin(safeOrigin, { serverOrigin: mock.origin, tlsMode: 'strict', now: 2 });
    await sendTunnelRequest(mock, connection, {
      requestId: 'safe-dns-1',
      url: `${safeOrigin}/v1/models`,
    });
    await waitFor(
      () => mock.state.messages.some(
        (message) => message.type === 'res_end' && message.requestId === 'safe-dns-1',
      ),
      3000,
      'safe DNS-bound request completion',
    );
    const head = mock.state.messages.find(
      (message) => message.type === 'res_head' && message.requestId === 'safe-dns-1',
    );
    assert.equal(head.status, 200);
    const body = mock.state.messages
      .filter((message) => message.type === 'res_chunk' && message.requestId === 'safe-dns-1')
      .map((message) => Buffer.from(message.data, 'base64').toString('utf8'))
      .join('');
    assert.match(body, /"ok":true/);
    assert.ok(lookupCalls.some((call) => call.hostname === 'model.intranet.test' && call.options.all === true));
  } finally {
    client.stop();
    await upstream.close();
    await mock.close();
  }
});

test('tunnel prompts once for private/loopback origins, persists the whitelist entry and skips repeat prompts', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win7-tunnel-prefs-'));
  t.after(() => { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {} });
  const store = new UserPreferencesStore(tempDir);
  const mock = await startMockTunnelServer();
  const upstream = await startTestUpstream((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok-private-model');
  });
  const authorizerCalls = [];
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: store,
    authorizeTargetOrigin: async (request) => {
      authorizerCalls.push(request);
      return { allowed: true };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    const origin = upstream.origin;
    await sendTunnelRequest(mock, connection, { requestId: 'private-1', url: `${origin}/v1/models` });
    await waitFor(
      () => mock.state.messages.some((m) => m.type === 'res_end' && m.requestId === 'private-1'),
      3000,
      'first private request completion',
    );
    assert.equal(authorizerCalls.length, 1);
    assert.equal(authorizerCalls[0].origin, origin);
    assert.equal(authorizerCalls[0].tlsInsecureSkipVerify, false);
    assert.equal(typeof authorizerCalls[0].url, 'string');
    const persisted = store.getTrustedTunnelEntry(origin, mock.origin);
    assert.ok(persisted);
    assert.equal(persisted.tlsMode, 'strict');
    assert.equal(typeof persisted.grantedAt, 'number');
    assert.equal(store.getTrustedTunnelEntry(origin, 'https://other-server.example'), null);
    const rawPreferences = JSON.parse(fs.readFileSync(path.join(tempDir, 'preferences.json'), 'utf8'));
    assert.ok(rawPreferences.trustedTunnelOriginsByServer[mock.origin].some((entry) => entry.origin === origin));

    // Second request to the same origin must be silently allowed without another prompt.
    await sendTunnelRequest(mock, connection, { requestId: 'private-2', url: `${origin}/v1/models` });
    await waitFor(
      () => mock.state.messages.some((m) => m.type === 'res_end' && m.requestId === 'private-2'),
      3000,
      'second private request completion',
    );
    assert.equal(authorizerCalls.length, 1);
  } finally {
    client.stop();
    await upstream.close();
    await mock.close();
  }
});

test('tunnel denies request when user rejects authorization and never contacts upstream', async () => {
  const mock = await startMockTunnelServer();
  const store = createMemoryPreferencesStore();
  let upstreamRequests = 0;
  const upstream = await startTestUpstream((request, response) => {
    upstreamRequests += 1;
    request.resume();
    response.writeHead(200);
    response.end('should-not-happen');
  });
  const authorizerCalls = [];
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: store,
    authorizeTargetOrigin: async (request) => {
      authorizerCalls.push(request);
      return { allowed: false };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, {
      requestId: 'denied-1',
      url: `${upstream.origin}/v1/chat/completions`,
    });
    await waitFor(
      () => mock.state.messages.some(
        (message) => message.type === 'res_error'
          && message.requestId === 'denied-1'
          && message.code === 'tunnel_target_denied',
      ),
      3000,
      'denied tunnel target error',
    );
    assert.equal(authorizerCalls.length, 1);
    assert.equal(upstreamRequests, 0);
    assert.equal(store.getTrustedTunnelEntry(upstream.origin, mock.origin), null);
  } finally {
    client.stop();
    await upstream.close();
    await mock.close();
  }
});

test('tunnel requires a second prompt when an already-trusted origin upgrades to tlsInsecureSkipVerify', async () => {
  const mock = await startMockTunnelServer();
  const store = createMemoryPreferencesStore();
  const origin = 'https://127.0.0.1:54443';
  store.grantTrustedTunnelOrigin(origin, { serverOrigin: mock.origin, tlsMode: 'strict', now: 100 });
  const authorizerCalls = [];
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: store,
    authorizeTargetOrigin: async (request) => {
      authorizerCalls.push(request);
      return { allowed: true };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, {
      requestId: 'tls-upgrade-1',
      url: `${origin}/v1/models`,
      tlsInsecureSkipVerify: true,
    });
    await waitFor(() => authorizerCalls.length === 1, 2000, 'TLS upgrade authorization prompt');
    assert.equal(authorizerCalls[0].origin, origin);
    assert.equal(authorizerCalls[0].tlsInsecureSkipVerify, true);
    assert.equal(store.getTrustedTunnelEntry(origin, mock.origin).tlsMode, 'insecure-allowed');
    await waitFor(
      () => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'tls-upgrade-1'),
      3000,
      'TLS upgrade request error (closed port)',
    );

    await sendTunnelRequest(mock, connection, {
      requestId: 'tls-upgrade-2',
      url: `${origin}/v1/models`,
      tlsInsecureSkipVerify: true,
    });
    await waitFor(
      () => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'tls-upgrade-2'),
      3000,
      'second TLS upgrade request error (closed port)',
    );
    assert.equal(authorizerCalls.length, 1, 'second insecure request must reuse the upgraded whitelist entry');
  } finally {
    client.stop();
    await mock.close();
  }
});

test('tunnel deduplicates concurrent same-origin authorization prompts into a single dialog', async () => {
  const mock = await startMockTunnelServer();
  const store = createMemoryPreferencesStore();
  const upstream = await startTestUpstream((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('concurrent-ok');
  });
  let authorizerCalls = 0;
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: store,
    authorizeTargetOrigin: async () => {
      authorizerCalls += 1;
      await delay(80);
      return { allowed: true };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    for (let i = 0; i < 3; i += 1) {
      await sendTunnelRequest(mock, connection, {
        requestId: `concurrent-${i}`,
        url: `${upstream.origin}/v1/models`,
      });
    }
    for (let i = 0; i < 3; i += 1) {
      await waitFor(
        () => mock.state.messages.some((m) => m.type === 'res_end' && m.requestId === `concurrent-${i}`),
        3000,
        `concurrent request ${i}`,
      );
    }
    assert.equal(authorizerCalls, 1);
  } finally {
    client.stop();
    await upstream.close();
    await mock.close();
  }
});

test('tunnel defaults to deny when no authorization callback or trusted entry is configured', async () => {
  const mock = await startMockTunnelServer();
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, {
      requestId: 'no-auth-1',
      url: 'http://127.0.0.1:11434/v1/models',
    });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error'
          && m.requestId === 'no-auth-1'
          && m.code === 'tunnel_target_denied',
      ),
      3000,
      'default deny error',
    );
  } finally {
    client.stop();
    await mock.close();
  }
});

test('local-llm-ws client handshake timeout aborts stalled upgrade and closes', async () => {
  const server = http.createServer((request, response) => {
    request.resume();
    response.writeHead(404);
    response.end();
  });
  const stalledSockets = new Set();
  server.on('upgrade', (_request, socket) => {
    stalledSockets.add(socket);
    socket.on('close', () => stalledSockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const errors = [];
  let closed = false;
  const client = new WebSocketClient(`ws://127.0.0.1:${port}/stall`, {
    handshakeTimeoutMs: 60,
    onError: (error) => { errors.push(error); },
    onClose: () => { closed = true; },
  });
  try {
    client.connect();
    await waitFor(() => closed, 1500, 'handshake timeout close');
    assert.ok(errors.some((error) => String(error.message).includes('handshake timeout')));
  } finally {
    for (const socket of stalledSockets) {
      try { socket.destroy(); } catch (_) { /* ignore */ }
    }
    client.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('gap 11: CGNAT 100.64.0.0/10 is allowed through explicit user authorization while link-local stays hard-blocked', async () => {
  const mock = await startMockTunnelServer();
  const authorizerCalls = [];
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: createMemoryPreferencesStore(),
    authorizeTargetOrigin: async (request) => {
      authorizerCalls.push(request);
      return { allowed: false };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, {
      requestId: 'cgnat-1',
      url: 'http://100.64.10.20:11434/v1/models',
    });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error' && m.requestId === 'cgnat-1' && m.code === 'tunnel_target_denied',
      ),
      3000,
      'CGNAT prompt/deny',
    );
    assert.equal(authorizerCalls.length, 1);
    assert.equal(authorizerCalls[0].origin, 'http://100.64.10.20:11434');
    assert.equal(authorizerCalls[0].isLoopback, false);

    // 169.254.0.0/16 remains hard-blocked before prompting.
    await sendTunnelRequest(mock, connection, {
      requestId: 'linklocal-1',
      url: 'http://169.254.169.254/latest/meta-data/',
    });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error' && m.requestId === 'linklocal-1' && m.code === 'blocked_target_address',
      ),
      3000,
      'link-local hard block',
    );
    assert.equal(authorizerCalls.length, 1);
  } finally {
    client.stop();
    await mock.close();
  }
});

test('gap 11: loopback targets (literal, localhost and DNS-resolved loopback) pass isLoopback true to the authorization prompt', async () => {
  const mock = await startMockTunnelServer();
  const authorizerCalls = [];
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: createMemoryPreferencesStore(),
    serverDenyThreshold: 100,
    lookupImpl: (hostname, options, callback) => {
      if (hostname === 'loopback-model.test') {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
        return;
      }
      callback(null, [{ address: '10.0.0.5', family: 4 }]);
    },
    authorizeTargetOrigin: async (request) => {
      authorizerCalls.push(request);
      return { allowed: false };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    const cases = [
      { id: 'loop-ip', url: 'http://127.0.0.1:11434/v1/models', origin: 'http://127.0.0.1:11434', loop: true },
      { id: 'loop-localhost', url: 'http://localhost:11434/v1/models', origin: 'http://localhost:11434', loop: true },
      { id: 'loop-v6', url: 'http://[::1]:11434/v1/models', origin: 'http://[::1]:11434', loop: true },
      { id: 'loop-dns', url: 'http://loopback-model.test:11434/v1/models', origin: 'http://loopback-model.test:11434', loop: true },
      { id: 'lan-1', url: 'http://10.0.0.5:11434/v1/models', origin: 'http://10.0.0.5:11434', loop: false },
    ];
    for (const item of cases) {
      await sendTunnelRequest(mock, connection, { requestId: item.id, url: item.url });
      await waitFor(
        () => mock.state.messages.some(
          (m) => m.type === 'res_error' && m.requestId === item.id && m.code === 'tunnel_target_denied',
        ),
        3000,
        `denied ${item.id}`,
      );
    }
    assert.equal(authorizerCalls.length, cases.length);
    for (const item of cases) {
      const call = authorizerCalls.find((entry) => entry.origin === item.origin);
      assert.ok(call, `expected prompt for ${item.origin}`);
      assert.equal(call.isLoopback, item.loop, `unexpected isLoopback for ${item.origin}`);
    }
  } finally {
    client.stop();
    await mock.close();
  }
});

test('gap 11: denied authorization enters a 10-minute session deny cooldown per server/origin/tlsMode and reset clears it', async () => {
  const mock = await startMockTunnelServer();
  let nowMs = 1000;
  let authorizerCalls = 0;
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: createMemoryPreferencesStore(),
    now: () => nowMs,
    denyCooldownMs: 600000,
    authorizeTargetOrigin: async () => {
      authorizerCalls += 1;
      return { allowed: false };
    },
  });
  const origin = 'http://10.8.8.8:11434';
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, { requestId: 'cd-1', url: `${origin}/v1/a` });
    await waitFor(() => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'cd-1'), 3000, 'first deny');
    assert.equal(authorizerCalls, 1);

    await sendTunnelRequest(mock, connection, { requestId: 'cd-2', url: `${origin}/v1/b` });
    await waitFor(() => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'cd-2'), 3000, 'cooldown deny');
    assert.equal(authorizerCalls, 1, 'repeat request within 10 minutes must be denied without re-prompting');

    // Different tlsMode has a distinct cooldown key and still prompts once.
    await sendTunnelRequest(mock, connection, {
      requestId: 'cd-tls',
      url: `${origin}/v1/c`,
      tlsInsecureSkipVerify: true,
    });
    await waitFor(() => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'cd-tls'), 3000, 'tls deny');
    assert.equal(authorizerCalls, 2);

    nowMs += 600001;
    await sendTunnelRequest(mock, connection, { requestId: 'cd-3', url: `${origin}/v1/d` });
    await waitFor(() => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'cd-3'), 3000, 'expired cooldown deny');
    assert.equal(authorizerCalls, 3, 'cooldown must expire after 10 minutes');

    client.resetAuthorizationState(mock.origin);
    await sendTunnelRequest(mock, connection, { requestId: 'cd-4', url: `${origin}/v1/e` });
    await waitFor(() => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'cd-4'), 3000, 'reset cooldown deny');
    assert.equal(authorizerCalls, 4, 'resetAuthorizationState must clear in-memory deny cooldown and whitelist');
  } finally {
    client.stop();
    await mock.close();
  }
});

test('gap 11: authorization prompt times out, denies request, releases request slot and cools down', async () => {
  const mock = await startMockTunnelServer();
  let authorizerCalls = 0;
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: createMemoryPreferencesStore(),
    authorizeTimeoutMs: 60,
    denyCooldownMs: 600000,
    authorizeTargetOrigin: () => {
      authorizerCalls += 1;
      return new Promise(() => {});
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, { requestId: 'to-1', url: 'http://10.9.9.9:11434/v1/models' });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error' && m.requestId === 'to-1' && m.code === 'tunnel_target_denied',
      ),
      2000,
      'authorization timeout denial',
    );
    assert.equal(client.requests.size, 0, 'request slot must be released after authorization timeout');
    assert.equal(authorizerCalls, 1);

    await sendTunnelRequest(mock, connection, { requestId: 'to-2', url: 'http://10.9.9.9:11434/v1/models' });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error' && m.requestId === 'to-2' && m.code === 'tunnel_target_denied',
      ),
      2000,
      'cooldown after timeout',
    );
    assert.equal(authorizerCalls, 1, 'timeout denial should also enter cooldown');
    assert.equal(client.requests.size, 0);
  } finally {
    client.stop();
    await mock.close();
  }
});

test('gap 11: strict TLS approval never silently authorizes insecure TLS and explicit downgrade restores strict mode', async () => {
  const mock = await startMockTunnelServer();
  const store = createMemoryPreferencesStore();
  const origin = 'https://127.0.0.1:54443';
  store.grantTrustedTunnelOrigin(origin, { serverOrigin: mock.origin, tlsMode: 'strict', now: 100 });
  let authorizerCalls = 0;
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: store,
    authorizeTargetOrigin: async (request) => {
      authorizerCalls += 1;
      // Simulate an explicit downgrade approval after prompting for insecure TLS.
      if (request.isLoopback) return { allowed: true };
      return { allowed: false };
    },
  });
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, {
      requestId: 'tls-strict-1',
      url: `${origin}/v1/models`,
      tlsInsecureSkipVerify: true,
    });
    await waitFor(() => authorizerCalls === 1, 2000, 'insecure prompt required');
    await waitFor(
      () => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'tls-strict-1'),
      3000,
      'insecure request finished',
    );
    assert.equal(store.getTrustedTunnelEntry(origin, mock.origin).tlsMode, 'insecure-allowed');

    // Explicitly write strict again; an insecure request must prompt again.
    store.grantTrustedTunnelOrigin(origin, { serverOrigin: mock.origin, tlsMode: 'strict', now: 200 });
    await sendTunnelRequest(mock, connection, {
      requestId: 'tls-strict-2',
      url: `${origin}/v1/models`,
      tlsInsecureSkipVerify: true,
    });
    await waitFor(() => authorizerCalls === 2, 2000, 'second insecure prompt after downgrade');
    await waitFor(
      () => mock.state.messages.some((m) => m.type === 'res_error' && m.requestId === 'tls-strict-2'),
      3000,
      'second insecure request finished',
    );
  } finally {
    client.stop();
    await mock.close();
  }
});

test('gap 11: repeated denials on one server trigger server-wide silent cooldown and recover after expiry or reset', async () => {
  const mock = await startMockTunnelServer();
  let nowMs = 5000;
  let authorizerCalls = 0;
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: createMemoryPreferencesStore(),
    now: () => nowMs,
    serverDenyWindowMs: 600000,
    serverDenyThreshold: 3,
    serverDenyCooldownMs: 600000,
    authorizeTargetOrigin: async () => {
      authorizerCalls += 1;
      return { allowed: false };
    },
  });
  const requestAndWait = async (connection, id, ip) => {
    await sendTunnelRequest(mock, connection, { requestId: id, url: `http://${ip}:11434/v1/models` });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error' && m.requestId === id && m.code === 'tunnel_target_denied',
      ),
      3000,
      `denied ${id}`,
    );
  };
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    for (let i = 1; i <= 3; i += 1) {
      await requestAndWait(connection, `server-deny-${i}`, `10.40.0.${i}`);
      assert.equal(authorizerCalls, i);
    }
    await requestAndWait(connection, 'server-deny-4', '10.40.0.4');
    assert.equal(authorizerCalls, 3, 'fourth distinct origin on a cooled-down server must be silently denied');

    nowMs += 600001;
    await requestAndWait(connection, 'server-deny-5', '10.40.0.5');
    assert.equal(authorizerCalls, 4, 'server-wide cooldown must expire after 10 minutes');

    await requestAndWait(connection, 'server-deny-6', '10.40.0.6');
    await requestAndWait(connection, 'server-deny-7', '10.40.0.7');
    assert.equal(authorizerCalls, 6, 'three fresh denials re-enter server-wide cooldown');
    await requestAndWait(connection, 'server-deny-8', '10.40.0.8');
    assert.equal(authorizerCalls, 6, 're-entered server-wide cooldown must deny without prompting');

    client.resetAuthorizationState(mock.origin);
    await requestAndWait(connection, 'server-deny-9', '10.40.0.9');
    assert.equal(authorizerCalls, 7, 'resetAuthorizationState must clear server-wide cooldown and history');
  } finally {
    client.stop();
    await mock.close();
  }
});

test('gap 11: deny cooldown table clears expired entries before evicting the oldest when full', async () => {
  let nowMs = 1000;
  const authorizerCalls = [];
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => 'http://127.0.0.1:55555',
    preferencesStore: createMemoryPreferencesStore(),
    now: () => nowMs,
    denyCooldownMs: 600000,
    serverDenyThreshold: 100,
    maxDenyCooldowns: 3,
    authorizeTargetOrigin: async (request) => {
      authorizerCalls.push(request.origin);
      return { allowed: false };
    },
  });
  const deny = (ip) => client._authorizeTargetOrigin({
    target: new URL(`http://${ip}:11434/v1/models`),
    tlsInsecureSkipVerify: false,
  });
  try {
    assert.equal(await deny('10.30.0.1'), false);
    assert.equal(await deny('10.30.0.2'), false);
    assert.equal(await deny('10.30.0.3'), false);
    assert.equal(client._denyCooldowns.size, 3);

    nowMs = 700000;
    assert.equal(await deny('10.30.0.4'), false);
    assert.equal(client._denyCooldowns.size, 1, 'expired cooldowns must be purged before evicting fresh ones');
    assert.ok(Array.from(client._denyCooldowns.keys()).some((key) => key.includes('10.30.0.4')));

    assert.equal(await deny('10.30.0.5'), false);
    assert.equal(await deny('10.30.0.6'), false);
    assert.equal(client._denyCooldowns.size, 3);
    assert.equal(await deny('10.30.0.7'), false);
    assert.equal(client._denyCooldowns.size, 3);
    assert.equal(
      Array.from(client._denyCooldowns.keys()).some((key) => key.includes('10.30.0.4')),
      false,
      'oldest active cooldown must be evicted first',
    );
    assert.ok(Array.from(client._denyCooldowns.keys()).some((key) => key.includes('10.30.0.5')));
    assert.ok(Array.from(client._denyCooldowns.keys()).some((key) => key.includes('10.30.0.7')));
    assert.equal(authorizerCalls.length, 7);
  } finally {
    client.stop();
  }
});

test('gap 11: late approval after authorization timeout is ignored, not whitelisted, and remains cooled down', async () => {
  const mock = await startMockTunnelServer();
  const store = createMemoryPreferencesStore();
  let resolvePrompt = null;
  let authorizerCalls = 0;
  const client = new LocalLlmTunnelClient({
    getServerUrl: () => mock.origin,
    getCookie: async () => 'session-cookie',
    getCaPem: () => null,
    preferencesStore: store,
    authorizeTimeoutMs: 80,
    denyCooldownMs: 600000,
    authorizeTargetOrigin: () => {
      authorizerCalls += 1;
      return new Promise((resolve) => { resolvePrompt = resolve; });
    },
  });
  const origin = 'http://10.50.0.1:11434';
  try {
    await client.syncSession();
    await waitFor(() => client.connected && mock.connections.length === 1, 2000, 'initial tunnel');
    const connection = mock.connections[0];
    await sendTunnelRequest(mock, connection, { requestId: 'late-1', url: `${origin}/v1/models` });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error' && m.requestId === 'late-1' && m.code === 'tunnel_target_denied',
      ),
      3000,
      'timeout denial',
    );
    assert.equal(authorizerCalls, 1);
    assert.equal(store.getTrustedTunnelEntry(origin, mock.origin), null);

    if (resolvePrompt) resolvePrompt({ allowed: true });
    await delay(100);
    assert.equal(store.getTrustedTunnelEntry(origin, mock.origin), null, 'late allowed must not be whitelisted');

    await sendTunnelRequest(mock, connection, { requestId: 'late-2', url: `${origin}/v1/models` });
    await waitFor(
      () => mock.state.messages.some(
        (m) => m.type === 'res_error' && m.requestId === 'late-2' && m.code === 'tunnel_target_denied',
      ),
      3000,
      'cooldown after late approval',
    );
    assert.equal(authorizerCalls, 1, 'late allowed must not clear deny cooldown');
    assert.equal(store.getTrustedTunnelEntry(origin, mock.origin), null);
  } finally {
    client.stop();
    await mock.close();
  }
});
