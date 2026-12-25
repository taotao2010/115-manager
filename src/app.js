import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import Busboy from 'busboy';
import { encodeRemotePath, normalizeRemotePath } from './direct-link.js';
import { errorMiddleware, passwordAuth } from './http.js';
import { createTokenWebDavHandler } from './token-webdav.js';
import { createWebDavHandler } from './webdav.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function createApp({ cfg, tokens, client, downloads }) {
  const app = express();
  const auth = passwordAuth(cfg.auth);
  if (cfg.server.trustProxy) app.set('trust proxy', cfg.server.trustProxy);
  app.disable('x-powered-by');
  if (cfg.tokenWebdav?.enabled) {
    const handler = createTokenWebDavHandler(tokens.store, cfg.tokenWebdav);
    app.locals.tokenWebdav = handler;
    app.use(handler.mountPath, handler);
  }
  if (cfg.webdav?.enabled) {
    const handler = createWebDavHandler(client, { ...cfg.webdav, tempDir: cfg.upload.tempDir, publicUrl: cfg.server.publicUrl });
    app.locals.webdav = handler;
    app.use(handler.mountPath, handler);
  }

  // Stable public URL: each request resolves a fresh 115 download URL.
  app.use('/d', async (req, res, next) => {
    try {
      if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).set('Allow', 'GET, HEAD').end();
      const remotePath = normalizeRemotePath(decodeURIComponent(req.path || '/'));
      const item = await client.resolve(remotePath);
      if (!item || item.isDir) return res.status(404).send('文件不存在');
      const url = await client.download(item, req.headers['user-agent']);
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).redirect(302, url);
    } catch (error) { next(error); }
  });

  app.use(express.json({ limit: '1mb' }));
  app.get('/api/auth', auth.status);
  app.post('/api/login', auth.login);
  app.post('/api/logout', auth.logout);
  app.use('/api', auth.require);
  app.use((req, res, next) => {
    if (req.path === '/' || req.path === '/app.js' || req.path === '/app.css') {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    next();
  });
  // Keep the small frontend uncached so newly added file actions appear immediately after deployment.
  app.use(express.static(path.join(root, 'public'), { index: false, maxAge: 0, etag: true }));

  app.get('/api/status', async (req, res) => {
    const pair = await tokens.getTokens();
    res.json({ title: cfg.server.siteTitle, rootId: cfg['115'].rootId, configured: Boolean(pair.accessToken && pair.refreshToken) });
  });
  app.get('/api/files', async (req, res) => {
    const remotePath = req.query.path || '/';
    const dir = await client.resolve(remotePath);
    if (!dir?.isDir) return res.status(404).json({ error: '目录不存在' });
    res.json({ path: remotePath, directory: dir, files: await client.list(dir.id) });
  });
  app.get('/api/download', async (req, res) => {
    const item = await client.resolve(req.query.path || '/');
    if (!item || item.isDir) return res.status(404).json({ error: '文件不存在' });
    const url = await client.download(item, req.headers['user-agent']);
    const headers = { 'User-Agent': req.headers['user-agent'] || '115-manager/1.0' };
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await fetch(url, { headers, redirect: 'follow' });
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
      const value = upstream.headers.get(key); if (value) res.set(key, value);
    }
    res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(item.name)}`).status(upstream.status);
    await pipeline(upstream.body, res);
  });
  app.get('/api/link', async (req, res) => {
    const item = await client.resolve(req.query.path || '/');
    if (!item || item.isDir) return res.status(404).json({ error: '文件不存在' });
    const remotePath = normalizeRemotePath(req.query.path);
    const baseUrl = String(cfg.server.publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const url = `${baseUrl}/d${encodeRemotePath(remotePath)}`;
    res.set('Cache-Control', 'no-store').json({ url });
  });
  app.post('/api/mkdir', async (req, res) => {
    validateName(req.body?.name);
    const parent = await client.resolve(req.body.path || '/');
    if (!parent?.isDir) return res.status(404).json({ error: '父目录不存在' });
    res.status(201).json(await client.mkdir(parent.id, req.body.name));
  });
  app.post('/api/rename', async (req, res) => {
    validateName(req.body?.name);
    const item = await client.resolve(mutationPath(req.body?.path));
    if (!item) return res.status(404).json({ error: '项目不存在' });
    res.json(await client.rename(item.id, req.body.name));
  });
  app.post('/api/delete', async (req, res) => {
    const item = await client.resolve(mutationPath(req.body?.path));
    if (!item) return res.status(404).json({ error: '项目不存在' });
    await client.remove(item.id, item.parentId); res.status(204).end();
  });
  app.post('/api/transfer', async (req, res) => {
    const remotePath = mutationPath(req.body?.path);
    if (!['copy', 'move'].includes(req.body.mode)) throw badRequest('mode 必须是 copy 或 move');
    if (typeof req.body.destination !== 'string' || !req.body.destination.startsWith('/')) throw badRequest('请填写目标目录的绝对路径');
    const item = await client.resolve(remotePath);
    const destination = await client.resolve(req.body.destination);
    if (!item || !destination?.isDir) return res.status(404).json({ error: '源项目或目标目录不存在' });
    if (req.body.mode === 'copy') await client.copy(item.id, destination.id); else await client.move(item.id, destination.id);
    res.status(204).end();
  });
  app.post('/api/upload', async (req, res) => {
    await fs.promises.mkdir(cfg.upload.tempDir, { recursive: true });
    const busboy = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { files: 1 } });
    let remotePath = '/', fileName = '', tempPath = '', writePromise;
    let result;
    busboy.on('field', (name, value) => { if (name === 'path') remotePath = value; });
    busboy.on('file', (name, stream, info) => {
      fileName = info.filename;
      tempPath = path.join(cfg.upload.tempDir, `web-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      writePromise = pipeline(stream, fs.createWriteStream(tempPath, { flags: 'wx' }));
      // Attach a handler while parsing; the original promise is awaited below.
      writePromise.catch(() => {});
    });
    try {
      await new Promise((resolve, reject) => {
        busboy.on('finish', resolve);
        busboy.on('error', reject);
        req.on('aborted', () => { busboy.destroy(); reject(badRequest('上传连接已中断')); });
        req.pipe(busboy);
      });
      if (!writePromise || !fileName) throw badRequest('没有收到上传文件');
      await writePromise;
      const parent = await client.resolve(remotePath);
      if (!parent?.isDir) throw Object.assign(new Error('目标目录不存在'), { status: 404 });
      result = await client.upload(tempPath, parent.id, fileName);
    } finally {
      await writePromise?.catch(() => {});
      if (tempPath) await fs.promises.rm(tempPath, { force: true });
    }
    res.status(201).json(result);
  });
  app.get('/api/download-tasks', (req, res) => res.json(downloads.list()));
  app.post('/api/download-tasks', async (req, res) => {
    const destinationPath = req.body.destinationPath || '/';
    const destination = await client.resolve(destinationPath);
    if (!destination?.isDir) return res.status(404).json({ error: '目标目录不存在' });
    const urls = Array.isArray(req.body.urls) ? req.body.urls : [];
    if (!urls.length) return res.status(400).json({ error: '请输入下载链接' });
    if (urls.length > 100) throw badRequest('一次最多添加 100 个下载链接');
    for (const url of urls) {
      let parsed;
      try { parsed = typeof url === 'string' ? new URL(url) : null; } catch {}
      if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) throw badRequest('离线下载只支持 HTTP/HTTPS 下载链接');
    }
    const tasks = [];
    for (const url of urls) {
      tasks.push(await downloads.add({ url, destinationId: destination.id, destinationPath }));
    }
    res.status(201).json(tasks);
  });
  app.delete('/api/download-tasks/:id', async (req, res) => {
    await downloads.cancel(req.params.id); res.status(204).end();
  });
  app.post('/api/download-tasks/:id/retry', async (req, res) => {
    res.json(await downloads.retry(req.params.id));
  });
  app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

  app.get('/{*path}', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.sendFile(path.join(root, 'public', 'index.html'));
  });
  app.use(errorMiddleware);

  return app;
}

const badRequest = message => Object.assign(new Error(message), { status: 400 });

function mutationPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || normalizeRemotePath(value) === '/') throw badRequest('请指定文件或文件夹的绝对路径，不能操作根目录');
  return normalizeRemotePath(value);
}

function validateName(value) {
  if (typeof value !== 'string' || !value.trim() || ['.', '..'].includes(value) || /[\/\\\u0000-\u001f\u007f]/.test(value)) throw badRequest('名称不能为空，不能包含路径分隔符或控制字符');
}
