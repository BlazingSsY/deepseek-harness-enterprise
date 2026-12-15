'use strict';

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

    this.state = {
      authenticated: false,
      accessToken: '',
      refreshToken: '',
      userId: '',
      username: '',
      companyId: '',
      hostedCookieValue: '',
      appUrl: '',
    };

    this._inflightRefresh = null;
    this._recentRefreshAttempts = [];
    this._pendingPasswordChange = null;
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

  /**
   * Perform login. If the server requires an initial password change
   * (`mustChangePassword: true`), hold the temporary access token in memory
   * until `completePasswordChange` finishes; otherwise establish /app/session.
   */
  async login({ username, password, companyId }) {
    this._pendingPasswordChange = null;
    const loginRes = await this.apiClient.login({ username, password, companyId });
    const accessToken = loginRes.accessToken;
    const refreshToken = loginRes.refreshToken || '';

    if (loginRes.mustChangePassword === true) {
      this._pendingPasswordChange = {
        accessToken,
        username,
        companyId: companyId || '',
        userId: loginRes.userId || (loginRes.user && loginRes.user.id) || '',
      };
      return {
        ok: true,
        mustChangePassword: true,
        username,
      };
    }

    return this._establishHostedSession({
      accessToken,
      refreshToken,
      username,
      companyId: companyId || '',
      fallbackUserId: loginRes.userId || (loginRes.user && loginRes.user.id) || '',
    });
  }

  /**
   * Complete mandatory first-login password change, then establish /app/session.
   */
  async completePasswordChange({ oldPassword, newPassword }) {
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
    const hosted = await this.apiClient.createHostedSession({
      accessToken,
      refreshToken,
    });

    await this.cookieAdapter.setHostedCookie(hosted.cookie);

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
  async handleUnauthorized() {
    if (!this.state.authenticated || !this.state.refreshToken) {
      await this._clearLocalSession('session_missing');
      return { recovered: false, reason: 'session_missing' };
    }

    if (this._inflightRefresh) {
      return this._inflightRefresh;
    }

    const nowMs = this.now();
    this._recentRefreshAttempts = this._recentRefreshAttempts.filter((ts) => nowMs - ts < 10000);
    if (this._recentRefreshAttempts.length >= 2) {
      await this._clearLocalSession('refresh_loop_detected');
      return { recovered: false, reason: 'refresh_loop_detected' };
    }
    this._recentRefreshAttempts.push(nowMs);

    this._inflightRefresh = (async () => {
      try {
        const refreshed = await this.apiClient.refresh({
          refreshToken: this.state.refreshToken,
        });
        const nextAccessToken = refreshed.accessToken;
        const nextRefreshToken = refreshed.refreshToken || this.state.refreshToken;

        const hosted = await this.apiClient.createHostedSession({
          accessToken: nextAccessToken,
          refreshToken: nextRefreshToken,
        });

        await this.cookieAdapter.setHostedCookie(hosted.cookie);

        this.state.accessToken = nextAccessToken;
        this.state.refreshToken = nextRefreshToken;
        this.state.hostedCookieValue = hosted.cookie.value;
        this.state.appUrl = hosted.appUrl;

        await this.onSessionRefreshed(hosted.appUrl);
        return { recovered: true, reason: 'refreshed', appUrl: hosted.appUrl };
      } catch (err) {
        await this._clearLocalSession('refresh_failed');
        return { recovered: false, reason: 'refresh_failed', error: err && err.message };
      } finally {
        this._inflightRefresh = null;
      }
    })();

    return this._inflightRefresh;
  }

  async logout() {
    const prevRefreshToken = this.state.refreshToken;
    const prevCookieValue = this.state.hostedCookieValue;

    await Promise.all([
      this.apiClient.deleteHostedSession({ cookieValue: prevCookieValue }).catch(() => {}),
      this.apiClient.logout({ refreshToken: prevRefreshToken }).catch(() => {}),
    ]);

    await this._clearLocalSession('logged_out');
  }

  async _clearLocalSession(reason) {
    this.state = {
      authenticated: false,
      accessToken: '',
      refreshToken: '',
      userId: '',
      username: '',
      companyId: '',
      hostedCookieValue: '',
      appUrl: '',
    };
    this._recentRefreshAttempts = [];
    this._pendingPasswordChange = null;
    await this.cookieAdapter.clearHostedCookies(this.getServerUrl()).catch(() => {});
    await this.onRequireLogin(reason);
  }
}

module.exports = {
  SessionManager,
};
