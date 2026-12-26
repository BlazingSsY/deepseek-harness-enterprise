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
