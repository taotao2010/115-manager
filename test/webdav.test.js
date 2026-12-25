import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { ConfigStore } from '../src/config.js';
import { TokenManager } from '../src/auth.js';

const authorization = `Basic ${Buffer.from('files:files-password').toString('base64')}`;

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), '115-manager-files-dav-'));
  const fileName = '100% literal%20 #?.mp4';
  const root = { id: '42', parentId: '', name: '', isDir: true };
  const folder = { id: '2', parentId: '42', name: '目录', isDir: true };
  const file = { id: '3', parentId: '42', name: fileName, isDir: false, size: 123, sha1: 'abc123', modifiedAt: 1000 };
  const entries = new Map([['/', root], ['/目录', folder], [`/${fileName}`, file]]);
  const calls = [];
  let nextId = 100;
  const find = id => [...entries].find(([, entry]) => entry.id === id);
  const childPath = (parentId, name) => `${find(parentId)[0].replace(/\/$/, '')}/${name}`;
  const client = {
    resolve: async remote => { calls.push(['resolve', remote]); return entries.get(remote) || null; },
    list: async id => [...entries.values()].filter(entry => entry.parentId === id),
    download: async (item, ua) => { calls.push(['download', item.id, ua]); return `https://115.example.com/file?fresh=${calls.length}`; },
    mkdir: async (parentId, name) => { calls.push(['mkdir', parentId, name]); entries.set(childPath(parentId, name), { id: String(nextId++), parentId, name, isDir: true }); },
    upload: async (temporary, parentId, name) => { calls.push(['upload', await fs.readFile(temporary, 'utf8'), parentId, name]); if (options.uploadFailure) throw new Error('模拟上传失败'); entries.set(childPath(parentId, name), { id: String(nextId++), parentId, name, isDir: false }); },
    remove: async (id, parentId) => { calls.push(['remove', id, parentId]); entries.delete(find(id)[0]); },
    rename: async (id, name) => { calls.push(['rename', id, name]); const [remote, item] = find(id); entries.delete(remote); entries.set(childPath(item.parentId, name), { ...item, name }); },
    move: async (id, parentId) => { calls.push(['move', id, parentId]); const [remote, item] = find(id); entries.delete(remote); entries.set(childPath(parentId, item.name), { ...item, parentId }); },
    copy: async (id, parentId) => { calls.push(['copy', id, parentId]); const [, item] = find(id); entries.set(childPath(parentId, item.name), { ...item, id: String(nextId++), parentId }); }
  };
  const configFile = path.join(directory, 'config.json');
  await fs.writeFile(configFile, JSON.stringify({
    auth: { enabled: true, password: 'admin-password' },
    '115': { tokenMode: 'local', accessToken: 'private-access', refreshToken: 'private-refresh', rootId: '42' },
    webdav: { enabled: true, path: '/dav', username: 'files', password: 'files-password', readOnly: options.readOnly ?? true, ...options.webdav },
    tokenWebdav: { enabled: true, username: 'tokens', password: 'tokens-password' }
  }));
  const store = new ConfigStore(configFile);
  const cfg = store.value;
  cfg.upload.tempDir = path.join(directory, 'uploads');
  const app = createApp({ cfg, tokens: new TokenManager(store), client, downloads: { list: () => [] } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await app.locals.tokenWebdav.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await fs.rm(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const mount = cfg.webdav.path;
  const request = (remote, { headers, ...options } = {}) => fetch(`${origin}${mount}${remote}`, { ...options, headers: { authorization, ...headers }, redirect: 'manual' });
  return { origin, mount, request, file, folder, entries, calls, directory, cfg };
}

test('file and token WebDAV authenticate separately and file access uses the configured 115 root', async t => {
  const { origin, request, calls } = await fixture(t);
  for (const method of ['GET', 'OPTIONS', 'PROPFIND', 'PUT', 'DELETE', 'MKCOL', 'COPY', 'MOVE']) {
    assert.equal((await fetch(`${origin}/dav/`, { method })).status, 401);
  }
  assert.deepEqual(calls, []);
  const listing = await request('/', { method: 'PROPFIND', headers: { depth: '1' } });
  assert.equal(listing.status, 207);
  const body = await listing.text();
  assert.equal((body.match(/<d:response>/g) || []).length, 3);
  assert.match(body, /<d:href>\/dav\/<\/d:href>/);
  assert.doesNotMatch(body, /private-access|private-refresh|config.json/);
  assert.equal((await fetch(`${origin}/tokens/tokens.json`, { headers: { authorization } })).status, 401);
  assert.equal((await request('/', { headers: { authorization: `Basic ${Buffer.from('tokens:tokens-password').toString('base64')}` } })).status, 401);
});

test('PROPFIND encodes literal percent paths once and respects finite depth', async t => {
  const { request, file } = await fixture(t);
  const encoded = `/${encodeURIComponent(file.name)}`;
  const result = await request(encoded, { method: 'PROPFIND', headers: { depth: '0' } });
  assert.equal(result.status, 207);
  assert.ok((await result.text()).includes(`/dav${encoded}`));
  const shallow = await request('/', { method: 'PROPFIND', headers: { depth: '0' } });
  assert.equal(((await shallow.text()).match(/<d:response>/g) || []).length, 1);
  assert.equal((await request('/', { method: 'PROPFIND', headers: { depth: 'infinity' } })).status, 403);
  assert.equal((await request('/', { method: 'PROPFIND', headers: { depth: '2' } })).status, 400);
  assert.equal((await request('/missing', { method: 'PROPFIND', headers: { depth: '1' } })).status, 404);
});

test('GET resolves a fresh download URL while HEAD and conditional reads return metadata', async t => {
  const { request, file, calls } = await fixture(t);
  const route = `/${encodeURIComponent(file.name)}`;
  const first = await request(route, { headers: { 'user-agent': 'WebDAV Player' } });
  const second = await request(route);
  assert.equal(first.status, 302);
  assert.notEqual(first.headers.get('location'), second.headers.get('location'));
  assert.ok(calls.some(call => call[0] === 'download' && call[2] === 'WebDAV Player'));
  const head = await request(route, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '123');
  assert.equal(await head.text(), '');
  assert.equal((await request(route, { headers: { 'if-none-match': '"abc123"' } })).status, 304);
  assert.equal((await request(route, { headers: { 'if-match': '"wrong"' } })).status, 412);
  assert.equal((await request('/missing')).status, 404);
});

test('read-only service rejects mutations and advertises class 1 without lock support', async t => {
  const { request, calls } = await fixture(t);
  const options = await request('/', { method: 'OPTIONS' });
  assert.equal(options.headers.get('dav'), '1');
  assert.doesNotMatch(options.headers.get('allow'), /PUT|DELETE|LOCK/);
  for (const method of ['PUT', 'MKCOL', 'DELETE', 'COPY', 'MOVE']) assert.equal((await request('/new', { method })).status, 403);
  for (const method of ['LOCK', 'UNLOCK', 'PROPPATCH']) assert.equal((await request('/new', { method })).status, 405);
  assert.deepEqual(calls, []);
});

test('writable WebDAV creates folders and uploads files with temporary-file cleanup', async t => {
  const { request, calls, cfg } = await fixture(t, { readOnly: false });
  assert.equal((await request('/new-folder', { method: 'MKCOL' })).status, 201);
  assert.equal((await request('/new-folder/new.txt', { method: 'PUT', body: 'uploaded-content' })).status, 201);
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(['upload', 'uploaded-content', '100', 'new.txt'])));
  assert.deepEqual(await fs.readdir(cfg.upload.tempDir), []);
  assert.equal((await request('/missing/new.txt', { method: 'PUT', body: 'content' })).status, 409);
  assert.equal((await request('/new-folder', { method: 'MKCOL' })).status, 405);
  assert.equal((await request('/with-body', { method: 'MKCOL', body: 'unsupported' })).status, 415);
});

test('existing files and root cannot be overwritten or modified accidentally', async t => {
  const { request, file, calls, entries } = await fixture(t, { readOnly: false });
  const route = `/${encodeURIComponent(file.name)}`;
  assert.equal((await request(route, { method: 'PUT', body: 'replacement' })).status, 412);
  for (const method of ['PUT', 'MKCOL', 'DELETE', 'MOVE', 'COPY']) assert.equal((await request('/', { method })).status, 403);
  assert.equal((await request('/bad%2F..%2Fname', { method: 'DELETE' })).status, 400);
  assert.equal((await request(route, { method: 'DELETE', headers: { 'if-match': '"wrong"' } })).status, 412);
  assert.equal(entries.get(`/${file.name}`).id, file.id);
  assert.ok(calls.every(call => call[0] === 'resolve'));
});

test('COPY, MOVE and DELETE preserve names and restrict destinations to the file mount', async t => {
  const { request, origin, file, entries, calls } = await fixture(t, { readOnly: false });
  const route = `/${encodeURIComponent(file.name)}`;
  const destination = `${origin}/dav/${encodeURIComponent('目录')}/copy.txt`;
  assert.equal((await request(route, { method: 'COPY', headers: { destination } })).status, 201);
  assert.ok(entries.has('/目录/copy.txt'));
  assert.ok(entries.has(`/${file.name}`));
  assert.equal((await request(route, { method: 'MOVE', headers: { destination: `${origin}/dav/renamed.mp4` } })).status, 201);
  assert.equal(entries.get('/renamed.mp4').id, file.id);
  assert.ok(calls.some(call => call[0] === 'rename' && call[1] === file.id));
  assert.equal((await request('/renamed.mp4', { method: 'MOVE', headers: { destination: `${origin}/dav/${encodeURIComponent('目录')}/moved.mp4` } })).status, 201);
  assert.ok(entries.has('/目录/moved.mp4'));
  assert.equal((await request('/目录/moved.mp4', { method: 'DELETE' })).status, 204);
  assert.ok(!entries.has('/目录/moved.mp4'));
  for (const destination of [`${origin}/tokens/tokens.json`, `${origin}/dav-other/a`, `${origin}/dav/`]) {
    assert.equal((await request('/目录/copy.txt', { method: 'MOVE', headers: { destination } })).status, 403);
  }
  assert.equal((await request('/目录/copy.txt', { method: 'MOVE', headers: { destination: 'https://other.example.com/dav/file' } })).status, 502);
});

test('copy conflicts and upload failures retain existing files and clean temporary files', async t => {
  const { request, origin, file, entries, cfg } = await fixture(t, { readOnly: false, uploadFailure: true });
  assert.equal((await request('/new.txt', { method: 'PUT', body: 'failed-content' })).status, 500);
  assert.deepEqual(await fs.readdir(cfg.upload.tempDir), []);
  assert.ok(entries.has(`/${file.name}`));
  assert.equal((await request(`/${encodeURIComponent(file.name)}`, { method: 'COPY', headers: { destination: `${origin}/dav/${encodeURIComponent(file.name)}`, overwrite: 'F' } })).status, 403);
  assert.equal((await request('/目录', { method: 'MOVE', headers: { destination: `${origin}/dav/${encodeURIComponent(file.name)}`, overwrite: 'F' } })).status, 412);
  assert.equal((await request('/目录', { method: 'COPY', headers: { destination: `${origin}/dav/${encodeURIComponent('目录')}/nested` } })).status, 403);
});

test('file WebDAV works at a custom mount path', async t => {
  const { request } = await fixture(t, { webdav: { path: '/private/files/' } });
  const listing = await request('/', { method: 'PROPFIND', headers: { depth: '1' } });
  assert.equal(listing.status, 207);
  assert.match(await listing.text(), /<d:href>\/private\/files\/<\/d:href>/);
});
