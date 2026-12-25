import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const TOKEN_FILE_NAME = 'tokens.json';
export const TOKEN_PROVIDER = '115open';
const MAX_TOKEN_FILE_SIZE = 64 * 1024;
const samePair = (a, b) => a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;
const tokenError = (message, status = 503) => Object.assign(new Error(message), { status });

export function validateTokens(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.accessToken !== 'string' || typeof value.refreshToken !== 'string') {
    throw tokenError('115 令牌必须包含 accessToken 和 refreshToken', 400);
  }
  const { accessToken, refreshToken } = value;
  if ([accessToken, refreshToken].some(token => !token.trim() || token !== token.trim() || /[\u0000-\u001f\u007f]/.test(token))) {
    throw tokenError('accessToken 和 refreshToken 不能为空，不能包含首尾空白或控制字符', 400);
  }
  return { accessToken, refreshToken };
}

function parseDocument(data) {
  let value;
  try { value = JSON.parse(String(data)); }
  catch { throw tokenError('WebDAV 上的 tokens.json 不是有效的 JSON', 400); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw tokenError('tokens.json 必须是包含 115open 的 JSON 对象', 400);
  }
  validateTokens(value[TOKEN_PROVIDER]);
  return value;
}

// Share refresh queues across stores for the same config in this process.
const localRefreshQueues = new Map();
const localLocks = new Map();

export class LocalTokenStore {
  constructor(filePath) {
    this.filePath = fs.realpathSync(path.resolve(filePath));
    this.label = '本地 config.json';
  }

  readSync() {
    let data;
    try { data = fs.readFileSync(this.filePath, 'utf8'); }
    catch { throw tokenError('读取本地令牌配置失败，请检查配置文件及权限'); }
    let document;
    try { document = JSON.parse(data); }
    catch { throw tokenError('本地令牌配置不是有效的 JSON', 400); }
    if (document?.['115']?.tokenMode !== 'local') {
      throw tokenError('本地令牌模式已变更，请重启服务以切换模式', 400);
    }
    return {
      document, tokens: validateTokens(document['115']), modifiedAt: fs.statSync(this.filePath).mtimeMs,
      etag: createHash('sha256').update(data).digest('hex')
    };
  }

  async read() { return this.readSync(); }

  async acquireLock({ wait = true } = {}) {
    const deadline = Date.now() + 30_000;
    while (true) {
      const held = localLocks.get(this.filePath);
      if (!held || held.released || Date.now() >= held.expiresAt) break;
      if (!wait || Date.now() >= deadline) throw tokenError('本地令牌已被其他请求锁定，请稍后重试', 423);
      await delay(100);
    }
    const lease = { released: false, expiresAt: Infinity };
    lease.release = async () => {
      lease.released = true;
      if (localLocks.get(this.filePath) === lease) localLocks.delete(this.filePath);
    };
    localLocks.set(this.filePath, lease);
    return lease;
  }

  async withLock(callback, { wait = true } = {}) {
    const run = async () => {
      const lease = await this.acquireLock({ wait });
      try { return await callback(lease); }
      finally { await lease.release(); }
    };
    if (!wait) return run();
    const previous = localRefreshQueues.get(this.filePath) || Promise.resolve();
    const ticket = previous.then(run);
    const settled = ticket.catch(() => {});
    localRefreshQueues.set(this.filePath, settled);
    try { return await ticket; }
    finally {
      if (localRefreshQueues.get(this.filePath) === settled) localRefreshQueues.delete(this.filePath);
    }
  }

  async writeTokens(tokens, { lock, expectedEtag, expectedTokens } = {}) {
    const pair = validateTokens(tokens);
    if (!lock) return this.withLock(lease => this.writeTokens(pair, { lock: lease, expectedEtag, expectedTokens }));
    if (localLocks.get(this.filePath) !== lock || lock.released || Date.now() >= lock.expiresAt) {
      throw tokenError('本地令牌锁已失效', 423);
    }
    // Synchronous read/check/rename leaves no async gap for another in-process writer.
    const current = this.readSync();
    if (samePair(current.tokens, pair)) return;
    if ((expectedEtag != null && current.etag !== expectedEtag)
      || (expectedTokens && !samePair(current.tokens, expectedTokens))) {
      throw tokenError('本地令牌配置已更新，请重新读取后再同步', 412);
    }
    const document = { ...current.document, '115': { ...current.document['115'], ...pair } };
    const tempPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    let handle;
    try {
      handle = fs.openSync(tempPath, 'wx', 0o600);
      fs.writeFileSync(handle, `${JSON.stringify(document, null, 2)}\n`);
      fs.fsyncSync(handle);
      fs.closeSync(handle);
      handle = undefined;
      fs.renameSync(tempPath, this.filePath);
      const directory = fs.openSync(path.dirname(this.filePath), 'r');
      try { fs.fsyncSync(directory); }
      catch (error) { if (!['EINVAL', 'ENOTSUP', 'EISDIR'].includes(error.code)) throw error; }
      finally { fs.closeSync(directory); }
    } catch {
      throw tokenError('写入本地令牌配置失败，请检查配置文件及所在目录的写入权限');
    } finally {
      if (handle !== undefined) fs.closeSync(handle);
      fs.rmSync(tempPath, { force: true });
    }
  }
}

export class WebDavTokenStore {
  constructor({ url, username = '', password = '', lockMode = 'auto' }) {
    let remote;
    try { remote = new URL(url); }
    catch { throw tokenError('请配置 115.tokensWebdav.url，为 tokens.json 的完整 HTTP/HTTPS 地址', 400); }
    if (!['http:', 'https:'].includes(remote.protocol) || remote.username || remote.password || remote.hash) {
      throw tokenError('115.tokensWebdav.url 必须是 HTTP/HTTPS 地址，账号密码请单独配置', 400);
    }
    if (!remote.pathname.endsWith(`/${TOKEN_FILE_NAME}`)) {
      throw tokenError('115.tokensWebdav.url 必须指向 WebDAV 上的 tokens.json 文件', 400);
    }
    if (typeof username !== 'string' || typeof password !== 'string'
      || /[:\u0000-\u001f\u007f]/.test(username) || /[\u0000-\u001f\u007f]/.test(password)) {
      throw tokenError('WebDAV username/password 必须是字符串，用户名不能包含冒号，账号密码不能包含控制字符', 400);
    }
    if (Boolean(username) !== Boolean(password)) throw tokenError('WebDAV username 和 password 必须成对配置', 400);
    if (!['auto', 'required', 'off'].includes(lockMode)) throw tokenError('115.tokensWebdav.lockMode 必须是 auto、required 或 off', 400);
    this.url = remote.href;
    this.label = 'WebDAV';
    this.authorization = username ? `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` : null;
    this.lockMode = lockMode;
    this.leases = new Set();
  }

  async request(method, { headers, body } = {}) {
    try {
      return await fetch(this.url, {
        method,
        headers: { ...(this.authorization ? { authorization: this.authorization } : {}), ...headers },
        body, redirect: 'manual', signal: AbortSignal.timeout(15_000)
      });
    } catch {
      throw tokenError('无法连接令牌 WebDAV，请检查网络和服务地址');
    }
  }

  async read() {
    const response = await this.request('GET', { headers: { 'cache-control': 'no-cache' } });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw tokenError(`读取 WebDAV tokens.json 失败 (HTTP ${response.status})`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_TOKEN_FILE_SIZE) throw tokenError('tokens.json 不能超过 64 KiB', 413);
      chunks.push(Buffer.from(chunk));
    }
    const document = parseDocument(Buffer.concat(chunks));
    const etag = response.headers.get('etag');
    return {
      tokens: validateTokens(document[TOKEN_PROVIDER]), document,
      etag: etag && !etag.startsWith('W/') ? etag : null
    };
  }

  async withLock(callback) {
    if (this.lockMode === 'off') return callback(null);
    const deadline = Date.now() + 30_000;
    let response;
    while (true) {
      response = await this.request('LOCK', {
        headers: { 'content-type': 'application/xml; charset=utf-8', depth: '0', timeout: 'Second-120' },
        body: '<?xml version="1.0"?><d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>'
      });
      await response.body?.cancel();
      if (response.status !== 423 || Date.now() >= deadline) break;
      await delay(250);
    }
    if (this.lockMode === 'auto' && [405, 501].includes(response.status)) return callback(null);
    if (![200, 201].includes(response.status)) throw tokenError(`获取 WebDAV 令牌锁失败 (HTTP ${response.status})`);
    const token = response.headers.get('lock-token');
    if (!/^<[^<>\s]+>$/.test(token || '')) throw tokenError('WebDAV 没有返回有效的 Lock-Token');
    const seconds = Number(/^Second-(\d+)$/i.exec(response.headers.get('timeout') || '')?.[1] ?? 120);
    const lease = { token, expiresAt: Date.now() + seconds * 1000 };
    this.leases.add(lease);
    let failed = false;
    try { return await callback(lease); }
    catch (error) { failed = true; throw error; }
    finally {
      this.leases.delete(lease);
      try {
        const unlocked = await this.request('UNLOCK', { headers: { 'lock-token': token } });
        await unlocked.body?.cancel();
        if (unlocked.status !== 204) throw tokenError(`释放 WebDAV 令牌锁失败 (HTTP ${unlocked.status})`);
      } catch (error) {
        if (!failed) throw error;
      }
    }
  }

  async writeTokens(tokens, { lock, expectedEtag, expectedTokens } = {}) {
    const pair = validateTokens(tokens);
    const current = await this.read();
    // PUT 可能已成功但响应丢失；同一对令牌无需再次覆盖。
    if (samePair(current.tokens, pair)) return;
    if ((expectedEtag != null && current.etag !== expectedEtag)
      || (expectedTokens && !samePair(current.tokens, expectedTokens))) {
      throw tokenError('WebDAV 令牌文件已被其他设备更新，请重新读取后再同步', 412);
    }
    const document = { ...current.document, [TOKEN_PROVIDER]: { ...current.document[TOKEN_PROVIDER], ...pair } };
    const data = `${JSON.stringify(document, null, 2)}\n`;
    if (Buffer.byteLength(data) > MAX_TOKEN_FILE_SIZE) throw tokenError('tokens.json 不能超过 64 KiB', 413);
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    if (current.etag) headers['if-match'] = current.etag;
    if (lock) headers.if = `(${lock.token})`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (lock && (!this.leases.has(lock) || Date.now() >= lock.expiresAt)) throw tokenError('WebDAV 令牌锁已失效', 423);
      let response;
      try { response = await this.request('PUT', { headers, body: data }); }
      catch (error) {
        if (attempt === 2) throw error;
        await delay(250);
        continue;
      }
      await response.body?.cancel();
      if ([200, 201, 204].includes(response.status)) return;
      if (response.status === 412) {
        if (samePair((await this.read()).tokens, pair)) return;
        throw tokenError('WebDAV 令牌文件已被其他设备更新，请重新读取后再同步', 412);
      }
      if (response.status < 500 || attempt === 2) throw tokenError(`保存 WebDAV tokens.json 失败 (HTTP ${response.status})`);
      await delay(250);
    }
  }
}
