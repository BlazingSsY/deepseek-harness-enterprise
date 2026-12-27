'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { requestJson, EnterpriseApiClient } = require('../src/api-client');

test('requestJson rejects promptly when the response stream is aborted mid-body', async () => {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => {
      // Send headers promising more bytes, then abruptly reset/close the connection.
      socket.write(
        'HTTP/1.1 200 OK\r\n'
        + 'Content-Type: application/json\r\n'
        + 'Content-Length: 500\r\n'
        + '\r\n'
        + '{"partial":',
      );
      setTimeout(() => {
        try { socket.destroy(); } catch (_) { /* ignore */ }
      }, 20);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const startedAt = Date.now();
    await assert.rejects(
      () => requestJson({
        baseUrl: `http://127.0.0.1:${port}`,
        method: 'GET',
        pathname: '/app/session',
        timeoutMs: 5000,
      }),
      (err) => err && /服务器响应/.test(String(err.message)),
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 2000, `aborted response should reject promptly, took ${elapsed}ms`);
  } finally {
    for (const socket of sockets) {
      try { socket.destroy(); } catch (_) { /* ignore */ }
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

test('EnterpriseApiClient.createHostedSession enforces same-origin /app appUrl boundaries', async () => {
  let nextAppUrl = '/app/';
  const server = http.createServer((request, response) => {
    request.resume();
    if (request.url === '/app/session') {
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'dsh_hosted_session=signed-value; Path=/app; HttpOnly; Secure; SameSite=Lax',
      });
      response.end(JSON.stringify({ userId: 'usr_test', appUrl: nextAppUrl }));
      return;
    }
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const client = new EnterpriseApiClient(() => ({
    serverUrl: origin,
    clientKey: 'k-test-key',
    caPem: null,
  }));

  try {
    nextAppUrl = '/app/chat/42';
    const relative = await client.createHostedSession({
      accessToken: 'access',
      refreshToken: 'refresh',
    });
    assert.equal(relative.appUrl, `${origin}/app/chat/42`);
    assert.equal(relative.cookie.name, 'dsh_hosted_session');
    assert.equal(relative.cookie.value, 'signed-value');

    nextAppUrl = '/app/';
    const defaulted = await client.createHostedSession({
      accessToken: 'access',
      refreshToken: 'refresh',
    });
    assert.equal(defaulted.appUrl, `${origin}/app/`);

    for (const rejectedAppUrl of [
      'https://evil.example/phish',
      '//evil.example/app/',
      '/admin',
      '/app-other/',
      `http://user:secret@127.0.0.1:${port}/app/`,
    ]) {
      nextAppUrl = rejectedAppUrl;
      await assert.rejects(
        () => client.createHostedSession({ accessToken: 'access', refreshToken: 'refresh' }),
        /托管工作区地址越界或非同源/,
        `expected rejection for appUrl ${rejectedAppUrl}`,
      );
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('requestJson injects same-origin Origin on non-GET/HEAD requests without overriding explicit Origin', async () => {
  const seen = [];
  const server = http.createServer((request, response) => {
    request.resume();
    seen.push({
      method: request.method,
      url: request.url,
      origin: request.headers.origin,
      cookie: request.headers.cookie,
    });
    const method = (request.method || 'GET').toUpperCase();
    if (request.url === '/app/session' && method === 'DELETE') {
      if (request.headers.origin !== `http://127.0.0.1:${server.address().port}`) {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'origin_forbidden' } }));
        return;
      }
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      ok: true,
      accessToken: 'acc',
      refreshToken: 'ref',
      companies: [],
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const client = new EnterpriseApiClient(() => ({
    serverUrl: origin,
    clientKey: 'k-test-key',
    caPem: null,
  }));

  try {
    // 1. Direct DELETE with wrong Origin is rejected by simulated origin-guard (403)
    const unguarded = await requestJson({
      baseUrl: origin,
      method: 'DELETE',
      pathname: '/app/session',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(unguarded.status, 403);

    // 2. deleteHostedSession injects exact same-origin Origin + Cookie and passes origin-guard (204)
    await client.deleteHostedSession({ cookieValue: 'sess-token-123' });
    const delReq = seen.find((item) => item.method === 'DELETE' && item.url === '/app/session' && item.cookie === 'dsh_hosted_session=sess-token-123');
    assert.ok(delReq, 'expected DELETE /app/session with Cookie header');
    assert.equal(delReq.origin, origin);

    // 3. Other write methods inject same-origin Origin; GET does not
    await client.fetchCompanies();
    await client.login({ username: 'alice', password: 'secret' });
    await client.changePassword({ accessToken: 'acc', oldPassword: 'old', newPassword: 'new' });
    await client.refresh({ refreshToken: 'ref' });
    await client.logout({ refreshToken: 'ref' });

    const byKey = new Map(seen.map((item) => [`${item.method} ${item.url}`, item]));
    assert.equal(byKey.get('GET /auth/companies').origin, undefined);
    assert.equal(byKey.get('POST /auth/login').origin, origin);
    assert.equal(byKey.get('POST /auth/change-password').origin, origin);
    assert.equal(byKey.get('POST /auth/refresh').origin, origin);
    assert.equal(byKey.get('POST /auth/logout').origin, origin);

    // 4. Lowercase explicit origin header is preserved (not overwritten)
    await requestJson({
      baseUrl: origin,
      method: 'POST',
      pathname: '/auth/custom',
      headers: { origin: 'https://caller.example' },
      body: {},
    });
    const customReq = seen.find((item) => item.method === 'POST' && item.url === '/auth/custom');
    assert.ok(customReq);
    assert.equal(customReq.origin, 'https://caller.example');

    // 5. createHostedSession also injects exact same-origin Origin
    await assert.rejects(
      () => client.createHostedSession({ accessToken: 'acc', refreshToken: 'ref' }),
      /dsh_hosted_session/,
    );
    const createReq = seen.find((item) => item.method === 'POST' && item.url === '/app/session');
    assert.ok(createReq);
    assert.equal(createReq.origin, origin);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
