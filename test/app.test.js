import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';

async function fixture(t, options = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), '115-manager-app-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  const calls = [];
  const file = { id: '9', parentId: '0', name: '电影 100% #?.mp4', isDir: false, size: 42 };
  const cfg = { server: { siteTitle: '115 Test', publicUrl: 'https://files.example.com' }, auth: { enabled: true, password: 'test-password' }, '115': { rootId: '0' }, upload: { tempDir }, ...options.cfg };
  const client = {
    resolve: async value => {
      calls.push(['resolve', value]);
      if (value === '/') return { id: '0', isDir: true };
      if (value === '/目标') return { id: '42', isDir: true };
      if (value === `/${file.name}`) return file;
      return null;
    },
    list: async () => [file],
    download: async () => `https://115.example.com/video?fresh=${calls.filter(call => call[0] === 'download').length + 1}`,
    ...Object.fromEntries(['mkdir', 'rename', 'move', 'copy', 'remove'].map(method => [method, async (...args) => { calls.push([method, ...args]); return {}; }])),
    upload: async (local, parent, name) => { calls.push(['upload', await fs.readFile(local, 'utf8'), parent, name]); return { rapid: true }; }
  };
  let downloadCount = 0;
  client.download = async () => `https://115.example.com/video?fresh=${++downloadCount}`;
  const downloads = {
    list: () => [], add: async task => { calls.push(['add', task]); return { id: 'task1' }; },
    cancel: async id => calls.push(['cancel', id]), retry: async id => ({ id })
  };
  const tokens = { getTokens: async () => ({ accessToken: 'never-expose-access', refreshToken: 'never-expose-refresh' }) };
  const server = createApp({ cfg, tokens, client, downloads }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const request = (route, options = {}) => fetch(`${origin}${route}`, { ...options, headers: { ...(cookie ? { cookie } : {}), ...options.headers }, redirect: 'manual' });
  const post = (route, body) => request(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const login = async () => {
    const response = await post('/api/login', { password: 'test-password' });
    assert.equal(response.status, 204);
    cookie = response.headers.get('set-cookie').split(';')[0];
  };
  return { calls, file, tempDir, request, post, login };
}

test('root frontend loads and password auth protects file APIs without exposing remote tokens', async t => {
  const { request, post, login } = await fixture(t);
  const home = await request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /离线下载/);
  assert.equal((await request('/api/files')).status, 401);
  assert.equal((await post('/api/login', { password: 'wrong' })).status, 401);
  await login();
  const status = await request('/api/status');
  assert.deepEqual(await status.json(), { title: '115 Test', rootId: '0', configured: true });
  assert.equal((await request('/api/files?path=%2F')).status, 200);
  assert.equal((await request('/app.js')).status, 200);
});

test('disabled WebDAV settings cannot expose files or accept WebDAV mutations', async t => {
  for (const mountPath of ['/dav', '/legacy-dav']) {
    const { calls, file, request } = await fixture(t, {
      cfg: { webdav: { enabled: false, path: mountPath, username: 'u', password: 'p' } }
    });
    const route = `${mountPath}/${encodeURIComponent(file.name)}`;
    const headers = { authorization: `Basic ${Buffer.from('u:p').toString('base64')}` };
    const home = await request(route, { headers });
    assert.equal(home.status, 200);
    assert.match(await home.text(), /离线下载/);
    assert.equal(home.headers.get('location'), null);
    assert.equal(home.headers.get('dav'), null);
    const options = await request(mountPath, { method: 'OPTIONS', headers });
    assert.equal(options.headers.get('dav'), null);
    assert.doesNotMatch(options.headers.get('allow') || '', /PROPFIND|PUT|MKCOL|LOCK/);
    for (const method of ['PROPFIND', 'PUT', 'DELETE', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK', 'PROPPATCH']) {
      const response = await request(route, { method, headers });
      assert.equal(response.status, 404, `${mountPath} ${method}`);
      assert.equal(response.headers.get('dav'), null);
      assert.equal(response.headers.get('www-authenticate'), null);
    }
    assert.deepEqual(calls, []);
  }
});

test('permanent direct links preserve literal percent and reserved characters and resolve a fresh URL on every visit', async t => {
  const { file, calls, request, login } = await fixture(t);
  await login();
  const result = await request(`/api/link?path=${encodeURIComponent(`/${file.name}`)}`);
  const { url } = await result.json();
  assert.equal(url, `https://files.example.com/d/${encodeURIComponent(file.name)}`);
  const route = new URL(url).pathname;
  const first = await request(route);
  const second = await request(route);
  assert.equal(first.status, 302);
  assert.equal(second.status, 302);
  assert.notEqual(first.headers.get('location'), second.headers.get('location'));
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal(calls.at(-1)[1], `/${file.name}`);
  assert.equal((await request('/d/missing')).status, 404);
  assert.equal((await request(route, { method: 'POST' })).status, 405);
});

test('file management, upload cleanup and offline task APIs target the selected 115 folder', async t => {
  const { file, calls, tempDir, request, post, login } = await fixture(t);
  await login();
  const remotePath = `/${file.name}`;
  assert.equal((await post('/api/mkdir', { path: '/', name: '新目录' })).status, 201);
  assert.equal((await post('/api/rename', { path: remotePath, name: '新名字.mp4' })).status, 200);
  for (const mode of ['copy', 'move']) assert.equal((await post('/api/transfer', { path: remotePath, destination: '/目标', mode })).status, 204);
  assert.equal((await post('/api/delete', { path: remotePath })).status, 204);
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(['copy', '9', '42'])));
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(['move', '9', '42'])));
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(['remove', '9', '0'])));
  const body = new FormData();
  body.append('path', '/目标');
  body.append('file', new Blob(['file-content']), '上传.txt');
  assert.equal((await request('/api/upload', { method: 'POST', body })).status, 201);
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(['upload', 'file-content', '42', '上传.txt'])));
  assert.deepEqual(await fs.readdir(tempDir), []);
  assert.equal((await post('/api/download-tasks', { urls: ['https://example.com/a.mp4'], destinationPath: '/目标' })).status, 201);
  assert.deepEqual(calls.find(call => call[0] === 'add')[1], { url: 'https://example.com/a.mp4', destinationId: '42', destinationPath: '/目标' });
  assert.equal((await request('/api/download-tasks/task1', { method: 'DELETE' })).status, 204);
});

test('invalid file actions cannot mutate the mount root or enqueue a partially invalid batch', async t => {
  const { calls, request, post, login } = await fixture(t);
  await login();
  for (const body of [{}, { path: '/' }, { path: 'relative' }]) assert.equal((await post('/api/delete', body)).status, 400);
  assert.equal((await post('/api/mkdir', { name: '../bad' })).status, 400);
  assert.equal((await post('/api/download-tasks', { urls: ['https://example.com/a.mp4', 'magnet:?xt=1'] })).status, 400);
  assert.equal(calls.some(call => ['remove', 'mkdir', 'add'].includes(call[0])), false);
  assert.equal((await request('/d/bad%ZZ')).status, 400);
  assert.equal((await request('/api/missing')).status, 404);
});
