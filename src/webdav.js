import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { safeEqual } from './http.js';
import { encodeRemotePath } from './direct-link.js';

const READ_METHODS = ['OPTIONS', 'PROPFIND', 'GET', 'HEAD'];
const WRITE_METHODS = ['PUT', 'MKCOL', 'DELETE', 'COPY', 'MOVE'];
const fail = (message, status) => Object.assign(new Error(message), { status });
const xml = value => String(value ?? '').replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]);
const etag = item => item.sha1 ? `"${item.sha1}"` : `W/"${createHash('sha256').update(`${item.id}:${item.size}:${item.modifiedAt}`).digest('hex')}"`;

export function configureWebDav(config) {
  config.enabled ??= false;
  config.path ||= '/dav';
  config.username ??= '115';
  config.password ??= '';
  config.readOnly ??= true;
  if (typeof config.enabled !== 'boolean' || typeof config.readOnly !== 'boolean') throw new Error('webdav.enabled 和 webdav.readOnly 必须是布尔值');
  if (!config.enabled) return config;
  if (typeof config.path !== 'string' || !config.path.startsWith('/')) throw new Error('webdav.path 必须是独立目录路径，例如 /dav');
  const parts = config.path.split('/').filter(Boolean);
  if (!parts.length || ['api', 'd', 'app.js', 'app.css'].includes(parts[0].toLowerCase())
    || parts.some(part => ['.', '..'].includes(part) || /[\\?#%\u0000-\u0020]/.test(part))) throw new Error('webdav.path 必须是独立目录路径，不能占用管理端或直链路径');
  config.path = `/${parts.join('/')}`;
  if (typeof config.username !== 'string' || !config.username.trim() || /[:\u0000-\u001f\u007f]/.test(config.username)
    || typeof config.password !== 'string' || !config.password.trim() || /[\u0000-\u001f\u007f]/.test(config.password)) throw new Error('请为 webdav 配置独立的非空 username 和 password');
  return config;
}

function remotePath(value) {
  const decoded = decodeURIComponent(value || '/');
  const parts = decoded.split('/').filter(Boolean);
  if (parts.some(part => ['.', '..'].includes(part) || /[\\\u0000-\u001f\u007f]/.test(part))) throw fail('WebDAV 文件路径无效', 400);
  return `/${parts.join('/')}`;
}

function split(value) {
  if (value === '/') throw fail('不能修改 WebDAV 根目录', 403);
  const index = value.lastIndexOf('/');
  return { parentPath: value.slice(0, index) || '/', name: value.slice(index + 1) };
}

function checkConditions(req, item) {
  const current = item ? etag(item) : null;
  if (req.headers['if-match'] && !String(req.headers['if-match']).split(',').some(tag => item && (tag.trim() === '*' || (!current.startsWith('W/') && tag.trim() === current)))) throw fail('文件版本不匹配', 412);
  if (req.headers['if-none-match'] && String(req.headers['if-none-match']).split(',').some(tag => item && (tag.trim() === '*' || tag.trim().replace(/^W\//, '') === current.replace(/^W\//, '')))) {
    if (['GET', 'HEAD'].includes(req.method)) return false;
    throw fail('目标文件已存在', 412);
  }
  return true;
}

export function createWebDavHandler(client, settings) {
  const config = configureWebDav({ ...settings, enabled: true });
  const router = async (req, res, next) => {
    try {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization || '');
      const credentials = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
      const separator = credentials.indexOf(':');
      if (separator < 0 || !safeEqual(credentials.slice(0, separator), config.username) || !safeEqual(credentials.slice(separator + 1), config.password)) {
        return res.status(401).set('WWW-Authenticate', 'Basic realm="115 Files WebDAV", charset="UTF-8"').end();
      }
      const allow = [...READ_METHODS, ...(config.readOnly ? [] : WRITE_METHODS)].join(', ');
      res.set({ DAV: '1', 'MS-Author-Via': 'DAV', Allow: allow });
      const sourcePath = remotePath(req.path);
      if (req.method === 'OPTIONS') return res.status(200).end();
      if (config.readOnly && WRITE_METHODS.includes(req.method)) return res.status(403).end();
      if (![...READ_METHODS, ...WRITE_METHODS].includes(req.method)) return res.status(405).end();
      if (req.headers.if) return res.status(412).end();

      if (req.method === 'PROPFIND') {
        const depth = req.headers.depth ?? 'infinity';
        if (depth === 'infinity') return res.status(403).type('application/xml').send('<d:error xmlns:d="DAV:"><d:propfind-finite-depth/></d:error>');
        if (!['0', '1'].includes(depth)) return res.status(400).end();
        const item = await client.resolve(sourcePath);
        if (!item) return res.status(404).end();
        const entries = [item, ...(item.isDir && depth === '1' ? await client.list(item.id) : [])];
        const responses = entries.map((entry, index) => {
          const fullPath = index === 0 ? sourcePath : `${sourcePath === '/' ? '' : sourcePath}/${entry.name}`;
          const href = `${encodeRemotePath(config.path)}${encodeRemotePath(fullPath)}${entry.isDir && fullPath !== '/' ? '/' : ''}`;
          return `<d:response><d:href>${xml(href)}</d:href><d:propstat><d:prop><d:displayname>${xml(entry.name || '115')}</d:displayname><d:resourcetype>${entry.isDir ? '<d:collection/>' : ''}</d:resourcetype><d:getcontentlength>${entry.isDir ? 0 : Number(entry.size || 0)}</d:getcontentlength><d:getlastmodified>${new Date(entry.modifiedAt || 0).toUTCString()}</d:getlastmodified><d:getetag>${xml(etag(entry))}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        }).join('');
        return res.status(207).type('application/xml').send(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`);
      }
      if (['GET', 'HEAD'].includes(req.method)) {
        const item = await client.resolve(sourcePath);
        if (!item) return res.status(404).end();
        if (item.isDir) return res.status(405).end();
        res.set({ ETag: etag(item), 'Last-Modified': new Date(item.modifiedAt || 0).toUTCString() });
        if (!checkConditions(req, item)) return res.status(304).end();
        if (req.method === 'HEAD') return res.status(200).set({ 'Content-Length': String(item.size || 0), 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' }).end();
        return res.redirect(302, await client.download(item, req.headers['user-agent']));
      }
      split(sourcePath);
      if (req.method === 'MKCOL' || req.method === 'PUT') {
        const { parentPath, name } = split(sourcePath);
        const parent = await client.resolve(parentPath);
        if (!parent?.isDir) return res.status(409).end();
        const existing = await client.resolve(sourcePath);
        checkConditions(req, existing);
        if (existing) return res.status(req.method === 'PUT' ? 412 : 405).end();
        if (req.method === 'MKCOL') {
          if (Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding']) return res.status(415).end();
          await client.mkdir(parent.id, name);
        } else {
          await fs.promises.mkdir(config.tempDir, { recursive: true });
          const temporary = path.join(config.tempDir, `dav-${process.pid}-${randomUUID()}`);
          try {
            await pipeline(req, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
            if (await client.resolve(sourcePath)) return res.status(412).end();
            await client.upload(temporary, parent.id, name);
          } finally { await fs.promises.rm(temporary, { force: true }); }
        }
        return res.status(201).end();
      }
      const source = await client.resolve(sourcePath);
      if (!source) return res.status(404).end();
      checkConditions(req, source);
      if (req.method === 'DELETE') {
        await client.remove(source.id, source.parentId);
        return res.status(204).end();
      }
      if (!req.headers.destination) return res.status(400).end();
      let destination;
      try { destination = new URL(req.headers.destination, `${req.protocol}://${req.get('host')}`); }
      catch { return res.status(400).end(); }
      const trustedOrigins = [`${req.protocol}://${req.get('host')}`, ...(config.publicUrl ? [new URL(config.publicUrl).origin] : [])];
      if (!trustedOrigins.includes(destination.origin) || destination.username || destination.password || destination.search || destination.hash) return res.status(502).end();
      const decoded = remotePath(destination.pathname);
      if (!decoded.startsWith(`${config.path}/`)) return res.status(403).end();
      const targetPath = decoded.slice(config.path.length);
      split(targetPath);
      if (targetPath === sourcePath || (source.isDir && targetPath.startsWith(`${sourcePath}/`))) return res.status(403).end();
      if (req.headers.overwrite && !['T', 'F'].includes(req.headers.overwrite)) return res.status(400).end();
      if (await client.resolve(targetPath)) return res.status(412).end();
      const { parentPath, name } = split(targetPath);
      const parent = await client.resolve(parentPath);
      if (!parent?.isDir) return res.status(409).end();
      const incomingPath = `${parentPath === '/' ? '' : parentPath}/${source.name}`;
      if (incomingPath !== sourcePath && incomingPath !== targetPath && await client.resolve(incomingPath)) return res.status(409).end();
      if (req.method === 'MOVE') {
        if (String(parent.id) !== String(source.parentId)) await client.move(source.id, parent.id);
        if (name !== source.name) await client.rename(source.id, name);
      } else {
        if (incomingPath === sourcePath) return res.status(409).end();
        await client.copy(source.id, parent.id);
        if (name !== source.name) {
          const copied = await client.resolve(incomingPath);
          if (!copied) throw fail('复制完成，但未找到新文件以重命名', 502);
          await client.rename(copied.id, name);
        }
      }
      return res.status(201).end();
    } catch (error) { next(error); }
  };
  router.mountPath = config.path;
  return router;
}
