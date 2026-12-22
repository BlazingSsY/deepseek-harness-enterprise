'use strict';

const RECENT_REFRESH_COALESCE_MS = 2500;

function createEmptyState() {
  return {
    authenticated: false,
    accessToken: '',
    refreshToken: '',
    userId: '',
    username: '',
    companyId: '',
    hostedCookieValue: '',
    appUrl: '',
  };
}

/**
 * Coordinates enterprise authentication, /app/session cookie establishment,
 * single-flight 401 auto-refresh, and clean logout.
 */
class SessionManager {
  constructor({
    apiClient,
    cookieAdapter,
    getServerUrl,
    onSessionRefreshed,
    onRequireLogin,
    now = () => Date.now(),
  }) {
    this.apiClient = apiClient;
    this.cookieAdapter = cookieAdapter;
    this.getServerUrl = getServerUrl;
    this.onSessionRefreshed = onSessionRefreshed || (() => {});
    this.onRequireLogin = onRequireLogin || (() => {});
    this.now = now;

    this.state = createEmptyState();

    this._inflightRefresh = null;
    this._recentRefreshAttempts = [];
    this._pendingPasswordChange = null;
    this._sessionEpoch = 0;
    this._tokenGeneration = 0;
    this._loggingOut = false;
    this._lastRefreshSucceededAt = -Infinity;
    this._lastRefreshedAppUrl = '';
  }

  getCurrentTokenGeneration() {
    return this._tokenGeneration;
  }

  getPublicState() {
    return {
      authenticated: this.state.authenticated,
      userId: this.state.userId,
      username: this.state.username,
      companyId: this.state.companyId,
      appUrl: this.state.appUrl,
      mustChangePassword: Boolean(this._pendingPasswordChange),
    };
  }

  _cleanupOrphanCredentials({ hosted, refreshToken }) {
    const cookieValue = hosted && hosted.cookie && typeof hosted.cookie.value === 'string'
      ? hosted.cookie.value
      : '';
    if (cookieValue && typeof this.apiClient.deleteHostedSession === 'function') {
      try {
        const result = this.apiClient.deleteHostedSession({ cookieValue });
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch (_) {
        // Best-effort orphan cleanup
      }
    }
    if (refreshToken && typeof this.apiClient.logout === 'function') {
      try {
        const result = this.apiClient.logout({ refreshToken });
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch (_) {
        // Best-effort orphan cleanup
      }
    }
  }

  /**
   * Perform login. If the server requires an initial password change
   * (`mustChangePassword: true`), hold the temporary access token in memory
   * until `completePasswordChange` finishes; otherwise establish /app/session.
   */
  async login({ username, password, companyId }) {
    this._sessionEpoch += 1;
    this._tokenGeneration += 1;
    const loginEpoch = this._sessionEpoch;
    this._pendingPasswordChange = null;
    const loginRes = await this.apiClient.login({ username, password, companyId });
    if (this._sessionEpoch !== loginEpoch) {
      const orphanRefreshToken = loginRes && typeof loginRes.refreshToken === 'string'
        ? loginRes.refreshToken
        : '';
      this._cleanupOrphanCredentials({ hosted: null, refreshToken: orphanRefreshToken });
      return { authenticated: false, reason: 'session_superseded' };
    }
    const accessToken = loginRes.accessToken;
    const refreshToken = loginRes.refreshToken || '';

    if (loginRes.mustChangePassword === true) {
      const passwordChangeReason = loginRes.passwordChangeReason === 'expired' ? 'expired' : 'initial';
      this._pendingPasswordChange = {
        accessToken,
        username,
        companyId: companyId || '',
        userId: loginRes.userId || (loginRes.user && loginRes.user.id) || '',
        passwordChangeReason,
      };
      return {
        ok: true,
        mustChangePassword: true,
        username,
        passwordChangeReason,
      };
    }

    try {
      return await this._establishHostedSession({
        accessToken,
        refreshToken,
        username,
        companyId: companyId || '',
        fallbackUserId: loginRes.userId || (loginRes.user && loginRes.user.id) || '',
      });
    } catch (err) {
      if (err && err.code === 'session_superseded') {
        return { authenticated: false, reason: 'session_superseded' };
      }
      throw err;
    }
  }

  /**
   * Complete mandatory first-login password change, then establish /app/session.
   */
  async completePasswordChange({ oldPassword, newPassword }) {
    this._sessionEpoch += 1;
    this._tokenGeneration += 1;
    const operationEpoch = this._sessionEpoch;
    const pending = this._pendingPasswordChange;
    if (!pending || !pending.accessToken) {
      throw new Error('当前没有待完成的改密会话，请重新登录');
    }

    const changed = await this.apiClient.changePassword({
      accessToken: pending.accessToken,
      oldPassword,
      newPassword,
    });

    const accessToken = changed.accessToken;
    const refreshToken = changed.refreshToken || '';
    if (this._sessionEpoch !== operationEpoch) {
      this._cleanupOrphanCredentials({ hosted: null, refreshToken });
      const error = new Error('会话已变更，请重新登录');
      error.code = 'session_superseded';
      throw error;
    }
    this._pendingPasswordChange = null;

    return this._establishHostedSession({
      accessToken,
      refreshToken,
      username: pending.username,
      companyId: pending.companyId,
      fallbackUserId: changed.userId || (changed.user && changed.user.id) || pending.userId || '',
    });
  }

  cancelPasswordChange() {
    this._pendingPasswordChange = null;
  }

  async _establishHostedSession({
    accessToken,
    refreshToken,
    username,
    companyId,
    fallbackUserId,
  }) {
    const expectedEpoch = this._sessionEpoch;
    const hosted = await this.apiClient.createHostedSession({
      accessToken,
      refreshToken,
    });
    if (this._sessionEpoch !== expectedEpoch) {
      this._cleanupOrphanCredentials({ hosted, refreshToken });
      const error = new Error('会话已变更，取消建立托管会话');
      error.code = 'session_superseded';
      throw error;
    }

    if (hosted && hosted.cookie) {
      await this.cookieAdapter.setHostedCookie(hosted.cookie);
    }
    if (this._sessionEpoch !== expectedEpoch) {
      this._cleanupOrphanCredentials({ hosted, refreshToken });
      const error = new Error('会话已变更，取消建立托管会话');
      error.code = 'session_superseded';
      throw error;
    }

    this.state = {
      authenticated: true,
      accessToken,
      refreshToken,
      userId: hosted.userId || fallbackUserId || '',
      username,
      companyId: companyId || '',
      hostedCookieValue: hosted.cookie.value,
      appUrl: hosted.appUrl,
    };
    this._recentRefreshAttempts = [];
    this._lastRefreshSucceededAt = -Infinity;
    this._lastRefreshedAppUrl = '';

    return {
      ok: true,
      mustChangePassword: false,
      appUrl: hosted.appUrl,
      userId: this.state.userId,
      username: this.state.username,
    };
  }

  /**
   * Check whether a completed HTTP response represents a hosted-app 401 requiring session recovery.
   * Requires the explicit `X-Dsh-Hosted-Auth: required` header from the hosted gateway.
   */
  isHostedAppUnauthorized({ url, statusCode, responseHeaders }) {
    if (statusCode !== 401 || typeof url !== 'string') return false;
    let parsedUrl;
    let parsedServer;
    try {
      parsedUrl = new URL(url);
      parsedServer = new URL(this.getServerUrl());
    } catch (_) {
      return false;
    }

    if (parsedUrl.origin !== parsedServer.origin) return false;
    const pathname = parsedUrl.pathname;
    if (pathname === '/app/session' || pathname.startsWith('/app/session/')) {
      return false;
    }
    const isAppPath = pathname === '/app' || pathname.startsWith('/app/');
    if (!isAppPath) return false;

    if (responseHeaders && typeof responseHeaders === 'object') {
      for (const [key, value] of Object.entries(responseHeaders)) {
        if (key.toLowerCase() === 'x-dsh-hosted-auth') {
          const val = Array.isArray(value) ? value.join(',') : String(value);
          if (val.toLowerCase().includes('required')) {
            return true;
          }
        }
      }
    }

    return false;
  }

  /**
   * Handle a 401 from /app/ or /app/api/ with single-flight refresh & loop protection.
   * @returns {Promise<{ recovered: boolean, reason: string, appUrl?: string }>}
   */
  async handleUnauthorized({ requestStartedAt, tokenGeneration } = {}) {
    if (this._loggingOut) {
      return { recovered: false, reason: 'session_superseded' };
    }
    const staleGeneration =
      typeof tokenGeneration === 'number' && tokenGeneration < this._tokenGeneration;
    if (!this.state.authenticated || !this.state.refreshToken) {
      if (staleGeneration) {
        return {
          recovered: true,
          reason: 'coalesced_recent_refresh',
          appUrl: this._lastRefreshedAppUrl || this.state.appUrl,
        };
      }
      await this._clearLocalSession('session_missing');
      return { recovered: false, reason: 'session_missing' };
    }

    if (this._inflightRefresh) {
      return this._inflightRefresh;
    }

    const nowMs = this.now();
    if (this._lastRefreshSucceededAt > -Infinity) {
      const elapsedMs = nowMs - this._lastRefreshSucceededAt;
      const startedBeforeRefresh =
        typeof requestStartedAt === 'number'
        && requestStartedAt < this._lastRefreshSucceededAt;
      if (staleGeneration || elapsedMs < RECENT_REFRESH_COALESCE_MS || startedBeforeRefresh) {
        return {
          recovered: true,
          reason: 'coalesced_recent_refresh',
          appUrl: this._lastRefreshedAppUrl || this.state.appUrl,
        };
      }
    } else if (staleGeneration) {
      return {
        recovered: true,
        reason: 'coalesced_recent_refresh',
        appUrl: this._lastRefreshedAppUrl || this.state.appUrl,
      };
    }

    this._recentRefreshAttempts = this._recentRefreshAttempts.filter((ts) => nowMs - ts < 10000);
    if (this._recentRefreshAttempts.length >= 2) {
      await this._clearLocalSession('refresh_loop_detected');
      return { recovered: false, reason: 'refresh_loop_detected' };
    }
    this._recentRefreshAttempts.push(nowMs);

    const refreshEpoch = this._sessionEpoch;
    const usedRefreshToken = this.state.refreshToken;
    const refreshPromise = (async () => {
      try {
        const refreshed = await this.apiClient.refresh({
          refreshToken: usedRefreshToken,
        });
        const nextAccessToken = refreshed.accessToken;
        const nextRefreshToken = refreshed.refreshToken || usedRefreshToken;

        if (this._sessionEpoch !== refreshEpoch) {
          this._cleanupOrphanCredentials({ hosted: null, refreshToken: nextRefreshToken });
          return { recovered: false, reason: 'session_superseded' };
        }

        const hosted = await this.apiClient.createHostedSession({
          accessToken: nextAccessToken,
          refreshToken: nextRefreshToken,
        });

        if (this._sessionEpoch !== refreshEpoch) {
          this._cleanupOrphanCredentials({ hosted, refreshToken: nextRefreshToken });
          return { recovered: false, reason: 'session_superseded' };
        }

        if (hosted && hosted.cookie) {
          await this.cookieAdapter.setHostedCookie(hosted.cookie);
        }
        if (this._sessionEpoch !== refreshEpoch) {
          this._cleanupOrphanCredentials({ hosted, refreshToken: nextRefreshToken });
          return { recovered: false, reason: 'session_superseded' };
        }

        this.state.accessToken = nextAccessToken;
        this.state.refreshToken = nextRefreshToken;
        this.state.hostedCookieValue = hosted.cookie.value;
        this.state.appUrl = hosted.appUrl;
        this.state.authenticated = true;
        this._tokenGeneration += 1;

        this._lastRefreshSucceededAt = this.now();
        this._lastRefreshedAppUrl = hosted.appUrl;

        await this.onSessionRefreshed(hosted.appUrl);
        return { recovered: true, reason: 'refreshed', appUrl: hosted.appUrl };
      } catch (err) {
        if (this._sessionEpoch !== refreshEpoch) {
          return { recovered: false, reason: 'session_superseded' };
        }
        await this._clearLocalSession('refresh_failed');
        return { recovered: false, reason: 'refresh_failed', error: err && err.message };
      }
    })();

    this._inflightRefresh = refreshPromise;
    try {
      return await refreshPromise;
    } finally {
      if (this._inflightRefresh === refreshPromise) {
        this._inflightRefresh = null;
      }
    }
  }

  async logout() {
    this._sessionEpoch += 1;
    this._tokenGeneration += 1;
    this._loggingOut = true;
    const prevRefreshToken = this.state.refreshToken;
    const prevCookieValue = this.state.hostedCookieValue;
    const inflight = this._inflightRefresh;
    this.state = createEmptyState();
    this._pendingPasswordChange = null;

    try {
      if (inflight && typeof inflight.then === 'function') {
        await Promise.race([
          inflight.catch(() => {}),
          new Promise((resolve) => {
            const timer = setTimeout(resolve, 2500);
            if (timer && typeof timer.unref === 'function') timer.unref();
          }),
        ]);
      }
    } finally {
      if (this._inflightRefresh === inflight) {
        this._inflightRefresh = null;
      }
    }

    await Promise.all([
      this.apiClient.deleteHostedSession({ cookieValue: prevCookieValue }).catch(() => {}),
      this.apiClient.logout({ refreshToken: prevRefreshToken }).catch(() => {}),
    ]);

    try {
      await this._clearLocalSession('logged_out');
    } finally {
      this._loggingOut = false;
    }
  }

  async _clearLocalSession(reason) {
    this._sessionEpoch += 1;
    this._tokenGeneration += 1;
    this.state = createEmptyState();
    this._recentRefreshAttempts = [];
    this._pendingPasswordChange = null;
    this._lastRefreshSucceededAt = -Infinity;
    this._lastRefreshedAppUrl = '';
    await this.cookieAdapter.clearHostedCookies(this.getServerUrl()).catch(() => {});
    await this.onRequireLogin(reason);
  }
}

module.exports = {
  SessionManager,
  RECENT_REFRESH_COALESCE_MS,
};
