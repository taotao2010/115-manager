import { validateTokens } from './token-store.js';

const PASSPORT_API = 'https://passportapi.115.com';
const samePair = (a, b) => a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;

export class TokenManager {
  constructor(configStore) {
    this.store = configStore.tokenStore;
    this.refreshing = null;
    // 回写失败时只在内存保留已刷新的令牌，重试同步，避免再次用旧 refreshToken 刷新。
    this.pending = null;
  }

  isExpiredCode(code) {
    return Number(code) === 99 || String(code).startsWith('401');
  }

  async getTokens() {
    if (this.refreshing) await this.refreshing;
    if (this.pending) await this.refresh();
    return (await this.store.read()).tokens;
  }

  async getAccessToken() {
    return (await this.getTokens()).accessToken;
  }

  async refresh(staleAccessToken) {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.store.withLock(async lock => {
      // 拿锁后重新读取，其他设备可能已经刷新了这对令牌。
      const current = await this.store.read();
      if (this.pending) {
        if (!samePair(current.tokens, this.pending.previous)) {
          this.pending = null;
          return current.tokens.accessToken;
        }
      } else {
        if (staleAccessToken !== undefined && staleAccessToken !== current.tokens.accessToken) {
          return current.tokens.accessToken;
        }
        const response = await fetch(`${PASSPORT_API}/open/refreshToken`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ refresh_token: current.tokens.refreshToken }),
          redirect: 'manual', signal: AbortSignal.timeout(30_000)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || Number(payload.code) !== 0 || !payload.data?.access_token || !payload.data?.refresh_token) {
          throw new Error(`115 令牌刷新失败 (${payload.code ?? response.status})，请检查${this.store.label || 'WebDAV'}中的 refreshToken；刷新令牌也失效时需重新授权`);
        }
        this.pending = {
          previous: current.tokens,
          tokens: validateTokens({ accessToken: payload.data.access_token, refreshToken: payload.data.refresh_token })
        };
      }
      const tokens = this.pending.tokens;
      try {
        await this.store.writeTokens(tokens, { lock, expectedEtag: current.etag, expectedTokens: current.tokens });
      } catch (error) {
        throw new Error(`115 令牌已刷新，但同步到 ${this.store.label || 'WebDAV'} 失败；当前进程会保留新令牌以重试同步：${error.message}`, { cause: error });
      }
      // 同步完成后，才允许其他请求使用新令牌。
      this.pending = null;
      return tokens.accessToken;
    }).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
}
