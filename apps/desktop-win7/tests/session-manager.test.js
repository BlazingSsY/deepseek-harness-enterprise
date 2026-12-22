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


test('SessionManager passes through passwordChangeReason expired and initial', async () => {
  const makeManager = (reason) => new SessionManager({
    apiClient: {
      async login() {
        return {
          accessToken: 'temp-token',
          mustChangePassword: true,
          userId: 'uid-1',
          passwordChangeReason: reason,
        };
      },
    },
    cookieAdapter: {
      async setHostedCookie() {},
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
  });

  const expiredManager = makeManager('expired');
  const expiredRes = await expiredManager.login({
    username: 'expired-user',
    password: 'old',
    companyId: 'comp-1',
  });
  assert.equal(expiredRes.mustChangePassword, true);
  assert.equal(expiredRes.passwordChangeReason, 'expired');
  assert.equal(expiredManager._pendingPasswordChange.passwordChangeReason, 'expired');

  const initialManager = makeManager(undefined);
  const initialRes = await initialManager.login({
    username: 'initial-user',
    password: 'old',
    companyId: 'comp-1',
  });
  assert.equal(initialRes.passwordChangeReason, 'initial');
  assert.equal(initialManager._pendingPasswordChange.passwordChangeReason, 'initial');

  const explicitInitialManager = makeManager('initial');
  const explicitInitialRes = await explicitInitialManager.login({
    username: 'initial-user-2',
    password: 'old',
    companyId: 'comp-1',
  });
  assert.equal(explicitInitialRes.passwordChangeReason, 'initial');
});

test('SessionManager logout clears cookies and memory even when server is unreachable', async () => {
  let clearCookiesCalls = 0;
  const loginReasons = [];
  const fakeApiClient = {
    async login() {
      return {
        accessToken: 'access-token-1',
        refreshToken: 'refresh-token-1',
        userId: 'uid-logout',
      };
    },
    async createHostedSession() {
      return {
        ok: true,
        appUrl: 'https://harness.jz/app/',
        userId: 'uid-logout',
        cookie: {
          url: 'https://harness.jz',
          name: 'dsh_hosted_session',
          value: 'cookie-logout',
          path: '/app',
          httpOnly: true,
          secure: true,
        },
      };
    },
    async deleteHostedSession() {
      throw new Error('ECONNREFUSED');
    },
    async logout() {
      throw new Error('ETIMEDOUT');
    },
  };
  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie() {},
      async clearHostedCookies() {
        clearCookiesCalls += 1;
      },
    },
    getServerUrl: () => 'https://harness.jz',
    onRequireLogin: async (reason) => loginReasons.push(reason),
  });

  await manager.login({
    username: 'logout-user',
    password: 'secret',
    companyId: 'comp-1',
  });
  assert.equal(manager.getPublicState().authenticated, true);

  await assert.doesNotReject(() => manager.logout());

  assert.equal(clearCookiesCalls, 1);
  assert.deepEqual(manager.state, {
    authenticated: false,
    accessToken: '',
    refreshToken: '',
    userId: '',
    username: '',
    companyId: '',
    hostedCookieValue: '',
    appUrl: '',
  });
  assert.equal(manager._pendingPasswordChange, null);
  assert.equal(manager.getPublicState().authenticated, false);
  assert.equal(loginReasons[loginReasons.length - 1], 'logged_out');
});

test('SessionManager logout during in-flight refresh discards stale result and revokes orphan refresh token', async () => {
  let refreshResolve;
  let refreshStartedResolve;
  const refreshStarted = new Promise((resolve) => { refreshStartedResolve = resolve; });
  const logoutCalls = [];
  const deleteCalls = [];
  const loginReasons = [];
  const setCookies = [];
  let createHostedCalls = 0;

  const fakeApiClient = {
    async login() {
      return {
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        userId: 'uid-epoch',
      };
    },
    async refresh({ refreshToken }) {
      assert.equal(refreshToken, 'refresh-1');
      refreshStartedResolve();
      return new Promise((resolve) => { refreshResolve = resolve; });
    },
    async createHostedSession({ accessToken }) {
      createHostedCalls += 1;
      assert.equal(createHostedCalls, 1, 'stale refresh must not create another hosted session');
      assert.equal(accessToken, 'access-1');
      return {
        ok: true,
        appUrl: 'https://harness.jz/app/',
        userId: 'uid-epoch',
        cookie: {
          url: 'https://harness.jz',
          name: 'dsh_hosted_session',
          value: 'cookie-initial',
          path: '/app',
        },
      };
    },
    async deleteHostedSession(args) {
      deleteCalls.push(args);
    },
    async logout(args) {
      logoutCalls.push(args);
    },
  };

  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie(cookie) { setCookies.push(cookie); },
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
    onRequireLogin: async (reason) => { loginReasons.push(reason); },
  });

  await manager.login({
    username: 'epoch-user',
    password: 'secret',
    companyId: 'comp-1',
  });
  const pending = manager.handleUnauthorized();
  await refreshStarted;
  await manager.logout();
  refreshResolve({
    accessToken: 'access-2',
    refreshToken: 'refresh-2',
  });
  const result = await pending;

  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'session_superseded');
  assert.equal(manager.getPublicState().authenticated, false);
  assert.equal(createHostedCalls, 1);
  assert.equal(setCookies.length, 1);
  assert.ok(logoutCalls.some((call) => call.refreshToken === 'refresh-2'), 'orphan next refresh token must be revoked');
  assert.ok(logoutCalls.some((call) => call.refreshToken === 'refresh-1'), 'logout must revoke active refresh token');
  assert.deepEqual(loginReasons, ['logged_out']);
});

test('SessionManager logout during in-flight refresh hosted-session creation revokes orphan hosted cookie', async () => {
  let createHostedResolve;
  let createStartedResolve;
  const createStarted = new Promise((resolve) => { createStartedResolve = resolve; });
  const logoutCalls = [];
  const deleteCalls = [];
  let createCalls = 0;

  const fakeApiClient = {
    async login() {
      return { accessToken: 'a1', refreshToken: 'r1', userId: 'uid-epoch-2' };
    },
    async refresh() {
      return { accessToken: 'a2', refreshToken: 'r2' };
    },
    async createHostedSession() {
      createCalls += 1;
      if (createCalls === 1) {
        return {
          ok: true,
          appUrl: 'https://harness.jz/app/',
          userId: 'uid-epoch-2',
          cookie: { value: 'cookie-initial' },
        };
      }
      createStartedResolve();
      return new Promise((resolve) => { createHostedResolve = resolve; });
    },
    async deleteHostedSession(args) { deleteCalls.push(args); },
    async logout(args) { logoutCalls.push(args); },
  };

  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie() {},
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
  });
  await manager.login({ username: 'epoch-user-2', password: 'secret' });
  const pending = manager.handleUnauthorized();
  await createStarted;
  await manager.logout();
  createHostedResolve({
    ok: true,
    appUrl: 'https://harness.jz/app/',
    userId: 'uid-epoch-2',
    cookie: { value: 'cookie-orphan' },
  });
  const result = await pending;

  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'session_superseded');
  assert.equal(manager.getPublicState().authenticated, false);
  assert.ok(deleteCalls.some((call) => call.cookieValue === 'cookie-orphan'));
  assert.ok(logoutCalls.some((call) => call.refreshToken === 'r2'));
});

test('SessionManager coalesces late pre-refresh 401 responses without triggering refresh_loop_detected', async () => {
  let nowMs = 1000;
  let refreshCalls = 0;
  let createCalls = 0;
  const loginReasons = [];

  const fakeApiClient = {
    async login() {
      return { accessToken: 'access-1', refreshToken: 'refresh-1', userId: 'uid-late' };
    },
    async refresh() {
      refreshCalls += 1;
      return { accessToken: `access-${refreshCalls + 1}`, refreshToken: `refresh-${refreshCalls + 1}` };
    },
    async createHostedSession({ accessToken }) {
      createCalls += 1;
      return {
        ok: true,
        appUrl: 'https://harness.jz/app/',
        userId: 'uid-late',
        cookie: { value: `cookie-${accessToken}` },
      };
    },
    async deleteHostedSession() {},
    async logout() {},
  };
  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie() {},
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
    onRequireLogin: async (reason) => { loginReasons.push(reason); },
    now: () => nowMs,
  });

  await manager.login({ username: 'late-user', password: 'secret' });
  const refreshed = await manager.handleUnauthorized();
  assert.equal(refreshed.recovered, true);
  assert.equal(refreshed.reason, 'refreshed');
  assert.equal(refreshCalls, 1);
  assert.equal(createCalls, 2);

  nowMs = 1200;
  const lateResults = await Promise.all([
    manager.handleUnauthorized(),
    manager.handleUnauthorized(),
    manager.handleUnauthorized(),
  ]);
  for (const lateResult of lateResults) {
    assert.equal(lateResult.recovered, true);
    assert.equal(lateResult.reason, 'coalesced_recent_refresh');
    assert.equal(lateResult.appUrl, 'https://harness.jz/app/');
  }
  assert.equal(refreshCalls, 1);
  assert.equal(createCalls, 2);
  assert.equal(manager.getPublicState().authenticated, true);
  assert.deepEqual(loginReasons, []);

  nowMs = 60000;
  const staleStarted = await manager.handleUnauthorized({ requestStartedAt: 900 });
  assert.equal(staleStarted.recovered, true);
  assert.equal(staleStarted.reason, 'coalesced_recent_refresh');
  assert.equal(refreshCalls, 1);

  nowMs = 60001;
  const fresh = await manager.handleUnauthorized();
  assert.equal(fresh.recovered, true);
  assert.equal(fresh.reason, 'refreshed');
  assert.equal(refreshCalls, 2);
});

test('gap 12: login interrupted by logout mid-request discards result and revokes orphan refresh token', async () => {
  let resolveLogin;
  const logoutCalls = [];
  const deleteCalls = [];
  let createHostedCalls = 0;
  const fakeApiClient = {
    login() {
      return new Promise((resolve) => { resolveLogin = resolve; });
    },
    async createHostedSession() {
      createHostedCalls += 1;
      throw new Error('must not be called');
    },
    async deleteHostedSession(args) { deleteCalls.push(args); },
    async logout(args) { logoutCalls.push(args); },
  };
  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie() {},
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
  });
  const loginPromise = manager.login({
    username: 'race-user',
    password: 'secret',
    companyId: 'comp-1',
  });
  await manager.logout();
  resolveLogin({
    accessToken: 'orphan-access',
    refreshToken: 'orphan-login-refresh',
    userId: 'uid-race',
  });
  const result = await loginPromise;
  assert.deepEqual(result, { authenticated: false, reason: 'session_superseded' });
  assert.equal(createHostedCalls, 0, 'superseded login must not create a hosted session');
  assert.equal(manager.getPublicState().authenticated, false);
  assert.ok(logoutCalls.some((call) => call.refreshToken === 'orphan-login-refresh'), 'orphan login refresh token must be revoked');
});

test('gap 12: login interrupted by logout after createHostedSession revokes orphan hosted session and refresh token', async () => {
  let resolveHosted;
  let hostedStartedResolve;
  const hostedStarted = new Promise((resolve) => { hostedStartedResolve = resolve; });
  const logoutCalls = [];
  const deleteCalls = [];
  const setCookies = [];
  const fakeApiClient = {
    async login() {
      return { accessToken: 'access-login-2', refreshToken: 'refresh-login-2', userId: 'uid-race-2' };
    },
    createHostedSession() {
      hostedStartedResolve();
      return new Promise((resolve) => { resolveHosted = resolve; });
    },
    async deleteHostedSession(args) { deleteCalls.push(args); },
    async logout(args) { logoutCalls.push(args); },
  };
  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie(cookie) { setCookies.push(cookie); },
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
  });
  const loginPromise = manager.login({
    username: 'race-user-2',
    password: 'secret',
    companyId: 'comp-1',
  });
  await hostedStarted;
  await manager.logout();
  resolveHosted({
    ok: true,
    appUrl: 'https://harness.jz/app/',
    userId: 'uid-race-2',
    cookie: { value: 'orphan-hosted-cookie' },
  });
  const result = await loginPromise;
  assert.deepEqual(result, { authenticated: false, reason: 'session_superseded' });
  assert.equal(setCookies.length, 0, 'superseded login must not write hosted cookie');
  assert.equal(manager.getPublicState().authenticated, false);
  assert.ok(deleteCalls.some((call) => call.cookieValue === 'orphan-hosted-cookie'));
  assert.ok(logoutCalls.some((call) => call.refreshToken === 'refresh-login-2'));
});

test('gap 12: stale token-generation 401 is coalesced without refresh loop while current-generation repeated 401 still detects loop', async () => {
  let nowMs = 1000;
  let refreshCalls = 0;
  let createCalls = 0;
  const loginReasons = [];
  const fakeApiClient = {
    async login() {
      return { accessToken: 'access-1', refreshToken: 'refresh-1', userId: 'uid-gen' };
    },
    async refresh() {
      refreshCalls += 1;
      return { accessToken: `access-${refreshCalls + 1}`, refreshToken: `refresh-${refreshCalls + 1}` };
    },
    async createHostedSession({ accessToken }) {
      createCalls += 1;
      return {
        ok: true,
        appUrl: 'https://harness.jz/app/',
        userId: 'uid-gen',
        cookie: { value: `cookie-${accessToken}` },
      };
    },
    async deleteHostedSession() {},
    async logout() {},
  };
  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie() {},
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
    onRequireLogin: async (reason) => { loginReasons.push(reason); },
    now: () => nowMs,
  });
  const genBeforeLogin = manager.getCurrentTokenGeneration();
  await manager.login({ username: 'gen-user', password: 'secret' });
  const genAfterLogin = manager.getCurrentTokenGeneration();
  assert.ok(genAfterLogin > genBeforeLogin);

  const firstRefresh = await manager.handleUnauthorized({ tokenGeneration: genAfterLogin, requestStartedAt: nowMs });
  assert.equal(firstRefresh.recovered, true);
  assert.equal(refreshCalls, 1);
  const genAfterRefresh = manager.getCurrentTokenGeneration();
  assert.ok(genAfterRefresh > genAfterLogin, 'successful refresh must advance token generation');

  // Late 401s from the previous token generation (even long after coalesce window) must not trigger a loop.
  nowMs += 60000;
  for (let i = 0; i < 3; i += 1) {
    const late = await manager.handleUnauthorized({ tokenGeneration: genAfterLogin });
    assert.equal(late.recovered, true);
    assert.equal(late.reason, 'coalesced_recent_refresh');
  }
  assert.equal(refreshCalls, 1);
  assert.equal(manager.getPublicState().authenticated, true);
  assert.deepEqual(loginReasons, []);

  // Real loop: current-generation 401s beyond the recent-refresh coalesce window keep refreshing
  // and eventually trip refresh_loop_detected.
  nowMs += 2600;
  const currentGen1 = manager.getCurrentTokenGeneration();
  const currentRefresh1 = await manager.handleUnauthorized({ tokenGeneration: currentGen1 });
  assert.equal(currentRefresh1.reason, 'refreshed');
  assert.equal(refreshCalls, 2);

  nowMs += 2600;
  const currentGen2 = manager.getCurrentTokenGeneration();
  const currentRefresh2 = await manager.handleUnauthorized({ tokenGeneration: currentGen2 });
  assert.equal(currentRefresh2.reason, 'refreshed');
  assert.equal(refreshCalls, 3);

  nowMs += 2600;
  const currentGen3 = manager.getCurrentTokenGeneration();
  const loopResult = await manager.handleUnauthorized({ tokenGeneration: currentGen3 });
  assert.equal(loopResult.recovered, false);
  assert.equal(loopResult.reason, 'refresh_loop_detected');
  assert.equal(refreshCalls, 3);
  assert.equal(manager.getPublicState().authenticated, false);
  assert.deepEqual(loginReasons, ['refresh_loop_detected']);
  assert.ok(createCalls >= 2);
});

test('gap 12: logout waits for in-flight refresh convergence and blocks late 401s during logging out', async () => {
  let refreshResolve;
  let refreshStartedResolve;
  const refreshStarted = new Promise((resolve) => { refreshStartedResolve = resolve; });
  const logoutCalls = [];
  const deleteCalls = [];
  const loginReasons = [];
  let refreshCalls = 0;
  const fakeApiClient = {
    async login() {
      return { accessToken: 'access-logout', refreshToken: 'refresh-logout-1', userId: 'uid-logout-race' };
    },
    async refresh() {
      refreshCalls += 1;
      refreshStartedResolve();
      return new Promise((resolve) => { refreshResolve = resolve; });
    },
    async createHostedSession({ accessToken }) {
      return {
        ok: true,
        appUrl: 'https://harness.jz/app/',
        userId: 'uid-logout-race',
        cookie: { value: `cookie-${accessToken}` },
      };
    },
    async deleteHostedSession(args) { deleteCalls.push(args); },
    async logout(args) { logoutCalls.push(args); },
  };
  const manager = new SessionManager({
    apiClient: fakeApiClient,
    cookieAdapter: {
      async setHostedCookie() {},
      async clearHostedCookies() {},
    },
    getServerUrl: () => 'https://harness.jz',
    onRequireLogin: async (reason) => { loginReasons.push(reason); },
  });
  await manager.login({ username: 'logout-race', password: 'secret' });
  const pendingRefresh = manager.handleUnauthorized();
  await refreshStarted;
  let logoutResolved = false;
  const logoutPromise = manager.logout().then(() => { logoutResolved = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(logoutResolved, false, 'logout must wait for the in-flight refresh to converge');

  const late = await manager.handleUnauthorized();
  assert.equal(late.recovered, false);
  assert.equal(late.reason, 'session_superseded');
  assert.equal(refreshCalls, 1, 'late 401 during logout must not start another refresh');

  refreshResolve({ accessToken: 'access-orphan', refreshToken: 'refresh-orphan' });
  const pendingResult = await pendingRefresh;
  assert.equal(pendingResult.recovered, false);
  assert.equal(pendingResult.reason, 'session_superseded');
  await logoutPromise;
  assert.equal(logoutResolved, true);
  assert.equal(manager.getPublicState().authenticated, false);
  assert.ok(logoutCalls.some((call) => call.refreshToken === 'refresh-orphan'), 'new orphan refresh token must be revoked');
  assert.ok(logoutCalls.some((call) => call.refreshToken === 'refresh-logout-1'), 'active refresh token must be revoked');
  assert.ok(deleteCalls.length >= 1);
  assert.deepEqual(loginReasons, ['logged_out']);
});
