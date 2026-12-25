import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { safeEqual } from './http.js';
import { LocalTokenStore, validateTokens } from './token-store.js';

const ALLOW = 'OPTIONS, PROPFIND, GET, HEAD, PUT, LOCK, UNLOCK';
const MAX_SIZE = 64 * 1024;
const fail = (message, status) => Object.assign(new Error(message), { status });
const xml = value => String(value).replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]);
const matches = (header, etag, weak = false) => String(header).split(',').some(value => {
  const tag = value.trim();
  return tag === '*' || (weak ? tag.replace(/^W\//, '') : tag) === etag;
});

export function configureTokenWebDav(config, tokenMode) {
  config.enabled ??= false;
  config.path ||= '/tokens';
  config.username ??= 'tokens';
  config.password ??= '';
  if (typeof config.enabled !== 'boolean') throw new Error('tokenWebdav.enabled 必须是布尔值');
  if (!config.enabled) return config;
  if (tokenMode !== 'local') throw new Error('tokenWebdav 只能在 115.tokenMode 为 local 时开启');
  if (typeof config.path !== 'string' || !config.path.startsWith('/')) throw new Error('tokenWebdav.path 必须是独立目录路径，例如 /tokens');
  const parts = config.path.split('/').filter(Boolean);
  if (!parts.length || ['api', 'd', 'app.js', 'app.css'].includes(parts[0].toLowerCase())
    || parts.some(part => ['.', '..'].includes(part) || /[\\?#%\u0000-\u0020]/.test(part))) {
    throw new Error('tokenWebdav.path 必须是独立目录路径，不能占用管理端或直链路径');
  }
  config.path = `/${parts.join('/')}`;
  if (typeof config.username !== 'string' || !config.username.trim() || /[:\u0000-\u001f\u007f]/.test(config.username)
    || typeof config.password !== 'string' || !config.password.trim() || /[\u0000-\u001f\u007f]/.test(config.password)) {
    throw new Error('请为 tokenWebdav 配置独立的非空 username 和 password，不能包含控制字符或用户名冒号');
  }
  return config;
}

export function createTokenWebDavHandler(store, settings) {
  if (!(store instanceof LocalTokenStore)) throw new Error('令牌 WebDAV 只能使用本地令牌存储');
  const config = configureTokenWebDav({ ...settings, enabled: true }, 'local');
  const router = express.Router({ caseSensitive: true, strict: true });
  const collectionHref = `${config.path}/`.split('/').map(encodeURIComponent).join('/');
  const fileHref = `${collectionHref}tokens.json`;
  const raw = express.raw({ type: () => true, limit: MAX_SIZE, inflate: false });
  let activeLock = null;

  function snapshot() {
    const current = store.readSync();
    const data = Buffer.from(`${JSON.stringify({ '115open': current.tokens }, null, 2)}\n`);
    return { ...current, data, configEtag: current.etag, etag: `"${createHash('sha256').update(data).digest('hex')}"` };
  }

  async function releaseLock() {
    const lock = activeLock;
    if (!lock) return;
    activeLock = null;
    clearTimeout(lock.timer);
    await lock.lease.release();
  }

  function extendLock(lock, seconds) {
    clearTimeout(lock.timer);
    lock.lease.expiresAt = Date.now() + seconds * 1000;
    lock.timer = setTimeout(() => {
      if (activeLock === lock) releaseLock().catch(() => {});
    }, seconds * 1000);
    lock.timer.unref();
  }

  function requestLease(req) {
    const match = /^(?:<[^>]+>\s*)?\(\s*<([^<>\s]+)>\s*\)$/.exec(String(req.headers.if || ''));
    if (!activeLock) {
      if (req.headers.if) throw fail('令牌锁已失效', 412);
      return null;
    }
    if (activeLock.lease.released || Date.now() >= activeLock.lease.expiresAt) throw fail('令牌锁已失效', 423);
    if (!match || match[1] !== activeLock.token) throw fail('令牌文件已被其他设备锁定', 423);
    return activeLock.lease;
  }

  function discovery() {
    if (!activeLock || activeLock.lease.released || Date.now() >= activeLock.lease.expiresAt) return '';
    return `<d:activelock><d:locktype><d:write/></d:locktype><d:lockscope><d:exclusive/></d:lockscope><d:depth>0</d:depth><d:timeout>Second-${Math.max(0, Math.ceil((activeLock.lease.expiresAt - Date.now()) / 1000))}</d:timeout><d:locktoken><d:href>${xml(activeLock.token)}</d:href></d:locktoken><d:lockroot><d:href>${xml(fileHref)}</d:href></d:lockroot></d:activelock>`;
  }

  function lockResponse(res) {
    return res.status(200).set({ 'Lock-Token': `<${activeLock.token}>`, Timeout: `Second-${Math.max(1, Math.ceil((activeLock.lease.expiresAt - Date.now()) / 1000))}` })
      .type('application/xml').send(`<?xml version="1.0" encoding="utf-8"?><d:prop xmlns:d="DAV:"><d:lockdiscovery>${discovery()}</d:lockdiscovery></d:prop>`);
  }

  function checkConditions(req, current) {
    if (req.headers['if-match'] && !matches(req.headers['if-match'], current.etag)) throw fail('令牌已更新，请重新读取', 412);
    if (req.headers['if-none-match'] && matches(req.headers['if-none-match'], current.etag, true)) {
      if (['GET', 'HEAD'].includes(req.method)) return false;
      throw fail('令牌文件已存在', 412);
    }
    return true;
  }

  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization || '');
    const credentials = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
    const separator = credentials.indexOf(':');
    if (separator < 0 || !safeEqual(credentials.slice(0, separator), config.username) || !safeEqual(credentials.slice(separator + 1), config.password)) {
      return res.status(401).set('WWW-Authenticate', 'Basic realm="115 Token WebDAV", charset="UTF-8"').end();
    }
    let remotePath;
    try { remotePath = decodeURIComponent(req.path); }
    catch { return res.status(400).end(); }
    if (!['/', '/tokens.json'].includes(remotePath)) return res.status(404).end();
    req.tokenFile = remotePath === '/tokens.json';
    res.set({ DAV: '1, 2', 'MS-Author-Via': 'DAV', Allow: ALLOW });
    if (req.method === 'PUT' || req.method === 'LOCK') return raw(req, res, next);
    req.resume();
    next();
  });

  router.use(async (req, res) => {
    if (activeLock && (activeLock.lease.released || Date.now() >= activeLock.lease.expiresAt)) await releaseLock();
    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method === 'PROPFIND') {
      if (req.headers.depth && !['0', '1', 'infinity'].includes(req.headers.depth)) return res.status(400).end();
      const current = snapshot();
      const entries = req.tokenFile ? [true] : req.headers.depth === '0' ? [false] : [false, true];
      const responses = entries.map(file => `<d:response><d:href>${xml(file ? fileHref : collectionHref)}</d:href><d:propstat><d:prop><d:displayname>${file ? 'tokens.json' : '115 Tokens'}</d:displayname><d:resourcetype>${file ? '' : '<d:collection/>'}</d:resourcetype><d:getcontentlength>${file ? current.data.length : 0}</d:getcontentlength><d:getcontenttype>${file ? 'application/json' : 'httpd/unix-directory'}</d:getcontenttype><d:getlastmodified>${new Date(current.modifiedAt).toUTCString()}</d:getlastmodified><d:getetag>${xml(current.etag)}</d:getetag><d:supportedlock>${file ? '<d:lockentry><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockentry>' : ''}</d:supportedlock><d:lockdiscovery>${file ? discovery() : ''}</d:lockdiscovery></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('');
      return res.status(207).type('application/xml').send(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`);
    }
    if (!req.tokenFile) return res.status(405).end();
    if (req.method === 'GET' || req.method === 'HEAD') {
      const current = snapshot();
      res.set({ ETag: current.etag, 'Last-Modified': new Date(current.modifiedAt).toUTCString() });
      if (!checkConditions(req, current)) return res.status(304).end();
      return res.status(200).set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(current.data.length) }).end(req.method === 'HEAD' ? undefined : current.data);
    }
    if (req.method === 'PUT') {
      let document;
      try { document = JSON.parse(String(req.body || '')); }
      catch { throw fail('tokens.json 不是有效的 JSON', 400); }
      const pair = validateTokens(document?.['115open']);
      const lease = requestLease(req);
      const write = async lock => {
        const current = snapshot();
        checkConditions(req, current);
        await store.writeTokens(pair, { lock, expectedEtag: current.configEtag, expectedTokens: current.tokens });
        return snapshot();
      };
      const saved = lease ? await write(lease) : await store.withLock(write, { wait: false });
      return res.status(204).set('ETag', saved.etag).end();
    }
    if (req.method === 'LOCK') {
      const seconds = Math.min(300, Math.max(30, Number(/Second-(\d+)/i.exec(req.headers.timeout || '')?.[1]) || 120));
      const body = String(req.body || '');
      if (!body) {
        if (!requestLease(req)) throw fail('没有可续期的令牌锁', 412);
        extendLock(activeLock, seconds);
        return lockResponse(res);
      }
      if (activeLock) throw fail('令牌文件已被其他设备锁定', 423);
      if (!/<(?:[\w.-]+:)?lockinfo[\s>]/.test(body) || !/<(?:[\w.-]+:)?exclusive[\s/>]/.test(body)
        || !/<(?:[\w.-]+:)?write[\s/>]/.test(body) || /<!DOCTYPE|<(?:[\w.-]+:)?shared[\s/>]/i.test(body)) {
        throw fail('只支持 exclusive write WebDAV 锁', 400);
      }
      snapshot();
      const lease = await store.acquireLock({ wait: false });
      activeLock = { token: `opaquelocktoken:${randomUUID()}`, lease };
      extendLock(activeLock, seconds);
      return lockResponse(res);
    }
    if (req.method === 'UNLOCK') {
      if (!activeLock || req.headers['lock-token'] !== `<${activeLock.token}>`) throw fail('Lock-Token 不匹配或已失效', 409);
      await releaseLock();
      return res.status(204).end();
    }
    return res.status(405).end();
  });

  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status || 500;
    res.status(status).json({ error: status >= 500 ? '令牌服务读写失败，请检查本地配置及权限' : error.type === 'entity.too.large' ? 'tokens.json 不能超过 64 KiB' : error.message });
  });
  router.mountPath = config.path;
  router.close = releaseLock;
  return router;
}
