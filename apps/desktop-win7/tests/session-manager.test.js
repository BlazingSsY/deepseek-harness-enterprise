'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSetCookieHeader,
  extractEnterpriseError,
  mapEnterpriseErrorMessage,
} = require('../src/api-client');
const { SessionManager } = require('../src/session-manager');

test('parseSetCookieHeader parses dsh_hosted_session attributes accurately', () => {
  const cookie = parseSetCookieHeader(
    'dsh_hosted_session=signed-abc-123; Path=/app; HttpOnly; Secure; SameSite=Lax; Max-Age=3600',
    'https://harness.jz',
  );
  assert.ok(cookie);
  assert.equal(cookie.url, 'https://harness.jz');
  assert.equal(cookie.name, 'dsh_hosted_session');
  assert.equal(cookie.value, 'signed-abc-123');
  assert.equal(cookie.path, '/app');
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.sameSite, 'lax');
  assert.equal(typeof cookie.expirationDate, 'number');
});

test('SessionManager handles login, single-flight 401 refresh, failure fallback, and logout', async () => {
  let refreshCount = 0;
  let createSessionCount = 0;
  let logoutCalls = 0;
  let deleteSessionCalls = 0;
  const setCookies = [];
  let clearCookiesCount = 0;
  const refreshedUrls = [];
  const loginReasons = [];
  let shouldFailRefresh = false;

  const fakeApiClient = {
    async login({ username }) {
      return {
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        userId: `uid-${username}`,
      };
    },
    async refresh({ refreshToken }) {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (shouldFailRefresh) {
        throw new Error('refresh_token_revoked');
      }
      assert.equal(refreshToken, 'refresh-1');
      return {
        accessToken: 'access-2',
        refreshToken: 'refresh-2',
      };
    },
    async createHostedSession({ accessToken }) {
      createSessionCount += 1;
      return {
        ok: true,
        appUrl: 'https://harness.jz/app/',
        userId: 'uid-alice',
        cookie: {
          url: 'https://harness.jz',
          name: 'dsh_hosted_session',
          value: `cookie-for-${accessToken}`,
          path: '/app',
          httpOnly: true,
          secure: true,
        },
      };
    },
    async deleteHostedSession() {
      deleteSessionCalls += 1;
    },
    async logout() {
      logoutCalls += 1;
    },
  };

  const fakeCookieAdapter = {
    async setHostedCookie(cookie) {
      setCookies.push(cookie);
    },
    async clearHostedCookies() {
      clearCookiesCount += 1;
    },
  };

  let fakeNow = 100000;
  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: fakeCookieAdapter,
    getServerUrl: () => 'https://harness.jz',
    onSessionRefreshed: async (url) => refreshedUrls.push(url),
    onRequireLogin: async (reason) => loginReasons.push(reason),
    now: () => fakeNow,
  });

  // 1. Login and establish hosted session
  const loginRes = await manager.login({
    username: 'alice',
    password: 'secret',
    companyId: 'avic-01',
  });
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.appUrl, 'https://harness.jz/app/');
  assert.equal(setCookies.length, 1);
  assert.equal(setCookies[0].value, 'cookie-for-access-1');
  assert.equal(manager.getPublicState().authenticated, true);

  // 2. isHostedAppUnauthorized matching
  assert.equal(
    manager.isHostedAppUnauthorized({
      url: 'https://harness.jz/app/api/models',
      statusCode: 401,
      responseHeaders: { 'X-Dsh-Hosted-Auth': ['required'] },
    }),
    true,
  );
  // N5: 401 without X-Dsh-Hosted-Auth: required must NOT trigger hosted session refresh
  assert.equal(
    manager.isHostedAppUnauthorized({
      url: 'https://harness.jz/app/api/models',
      statusCode: 401,
      responseHeaders: {},
    }),
    false,
  );
  assert.equal(
    manager.isHostedAppUnauthorized({
      url: 'https://harness.jz/app/session',
      statusCode: 401,
      responseHeaders: { 'X-Dsh-Hosted-Auth': ['required'] },
    }),
    false,
  );
  assert.equal(
    manager.isHostedAppUnauthorized({
      url: 'https://other.example/app/',
      statusCode: 401,
      responseHeaders: { 'X-Dsh-Hosted-Auth': ['required'] },
    }),
    false,
  );

  // 3. Concurrent 401 triggers single-flight refresh (only 1 refresh call for 3 triggers)
  const [r1, r2, r3] = await Promise.all([
    manager.handleUnauthorized(),
    manager.handleUnauthorized(),
    manager.handleUnauthorized(),
  ]);
  assert.equal(r1.recovered, true);
  assert.equal(r2.recovered, true);
  assert.equal(r3.recovered, true);
  assert.equal(refreshCount, 1);
  assert.equal(createSessionCount, 2);
  assert.equal(setCookies[1].value, 'cookie-for-access-2');
  assert.deepEqual(refreshedUrls, ['https://harness.jz/app/']);

  // 4. Refresh failure clears cookies and sends user back to login
  fakeNow += 20000;
  shouldFailRefresh = true;
  const failed = await manager.handleUnauthorized();
  assert.equal(failed.recovered, false);
  assert.equal(failed.reason, 'refresh_failed');
  assert.equal(manager.getPublicState().authenticated, false);
  assert.equal(clearCookiesCount, 1);
  assert.deepEqual(loginReasons, ['refresh_failed']);

  // 5. Login again and explicit logout
  await manager.login({ username: 'alice', password: 'secret', companyId: 'avic-01' });
  await manager.logout();
  assert.equal(deleteSessionCalls, 1);
  assert.equal(logoutCalls, 1);
  assert.equal(manager.getPublicState().authenticated, false);
  assert.equal(loginReasons[loginReasons.length - 1], 'logged_out');
});

test('B5: parses nested enterprise error envelopes including company_mismatch and account_locked retryAfterSeconds', () => {
  const mismatch = extractEnterpriseError({
    error: { code: 'company_mismatch', message: 'Company does not match account' },
  });
  assert.equal(mismatch.code, 'company_mismatch');
  assert.match(
    mapEnterpriseErrorMessage(403, { error: { code: 'company_mismatch' } }, 'fallback'),
    /单位.*不匹配/,
  );

  const lockedBody = {
    error: { code: 'account_locked', retryAfterSeconds: 180, message: 'Locked' },
  };
  assert.equal(extractEnterpriseError(lockedBody).retryAfterSeconds, 180);
  assert.match(mapEnterpriseErrorMessage(429, lockedBody, 'fallback'), /180 秒后重试/);
});

test('B5: supports first-login mustChangePassword flow before establishing /app/session', async () => {
  let createSessionCalls = 0;
  let changePasswordCalls = 0;
  const setCookies = [];

  const fakeApiClient = {
    async login() {
      return {
        accessToken: 'temp-access-token',
        mustChangePassword: true,
        userId: 'uid-newbie',
      };
    },
    async changePassword({ accessToken, oldPassword, newPassword }) {
      changePasswordCalls += 1;
      assert.equal(accessToken, 'temp-access-token');
      assert.equal(oldPassword, 'Init@1234');
      assert.equal(newPassword, 'NewStrong@5678');
      return {
        accessToken: 'full-access-token',
        refreshToken: 'full-refresh-token',
        userId: 'uid-newbie',
      };
    },
    async createHostedSession({ accessToken, refreshToken }) {
      createSessionCalls += 1;
      assert.equal(accessToken, 'full-access-token');
      assert.equal(refreshToken, 'full-refresh-token');
      return {
        ok: true,
        appUrl: 'https://harness.jz/app/',
        userId: 'uid-newbie',
        cookie: {
          url: 'https://harness.jz',
          name: 'dsh_hosted_session',
          value: 'cookie-after-change-pw',
          path: '/app',
          httpOnly: true,
          secure: true,
        },
      };
    },
  };

  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie(cookie) {
        setCookies.push(cookie);
      },
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
  });

  const step1 = await manager.login({
    username: 'newbie',
    password: 'Init@1234',
    companyId: 'comp-1',
  });
  assert.equal(step1.ok, true);
  assert.equal(step1.mustChangePassword, true);
  assert.equal(createSessionCalls, 0);
  assert.equal(manager.getPublicState().authenticated, false);
  assert.equal(manager.getPublicState().mustChangePassword, true);

  const step2 = await manager.completePasswordChange({
    oldPassword: 'Init@1234',
    newPassword: 'NewStrong@5678',
  });
  assert.equal(step2.ok, true);
  assert.equal(step2.mustChangePassword, false);
  assert.equal(step2.appUrl, 'https://harness.jz/app/');
  assert.equal(changePasswordCalls, 1);
  assert.equal(createSessionCalls, 1);
  assert.equal(setCookies.length, 1);
  assert.equal(setCookies[0].value, 'cookie-after-change-pw');
  assert.equal(manager.getPublicState().authenticated, true);
  assert.equal(manager.getPublicState().mustChangePassword, false);
});
