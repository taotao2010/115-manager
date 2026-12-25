import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/config.js';
import { TokenManager } from '../src/auth.js';
import { createApp } from '../src/app.js';
import { WebDavTokenStore } from '../src/token-store.js';
import { mockPassport, nativeFetch, newPair, oldPair, refreshResponse } from './helpers/dav.js';

const authorization = `Basic ${Buffer.from('tokens:private-password').toString('base64')}`;
const lockBody = '<?xml version="1.0"?><d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>';

async function fixture(t, settings = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), '115-manager-token-dav-'));
  const file = path.join(directory, 'config.json');
  const document = {
    auth: { enabled: true, password: 'admin-secret-not-exported' },
    '115': { tokenMode: 'local', ...oldPair, rootId: '42' },
    tokenWebdav: { enabled: true, path: '/tokens', username: 'tokens', password: 'private-password', ...settings },
    extra: { keep: ['private-setting'] }
  };
  await fs.writeFile(file, JSON.stringify(document));
  const store = new ConfigStore(file);
  const manager = new TokenManager(store);
  const app = createApp({ cfg: store.value, tokens: manager, client: {}, downloads: { list: () => [] } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await app.locals.tokenWebdav?.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await fs.rm(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `${origin}${store.value.tokenWebdav.path}`;
  const url = `${base}/tokens.json`;
  const request = (route, { headers, ...options } = {}) => nativeFetch(`${base}${route}`, { ...options, headers: { authorization, ...headers } });
  const put = (pair, headers = {}) => request('/tokens.json', { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ '115open': pair }) });
  return { file, document, store, manager, app, origin, base, url, request, put };
}

test('independent credentials protect every WebDAV method and the root contains only tokens.json', async t => {
  const { origin, base, request } = await fixture(t);
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'PUT', 'LOCK', 'UNLOCK']) {
    const result = await nativeFetch(`${base}/tokens.json`, { method });
    assert.equal(result.status, 401);
    assert.match(result.headers.get('www-authenticate'), /115 Token WebDAV/);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await request('/tokens.json', { headers: { authorization: `Basic ${Buffer.from('tokens:wrong').toString('base64')}` } })).status, 401);
  const login = await nativeFetch(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'admin-secret-not-exported' }) });
  assert.equal((await nativeFetch(`${base}/tokens.json`, { headers: { cookie: login.headers.get('set-cookie').split(';')[0] } })).status, 401);
  assert.equal((await nativeFetch(`${origin}/api/status`, { headers: { authorization } })).status, 401);
  const options = await request('/', { method: 'OPTIONS' });
  assert.equal(options.status, 200);
  assert.match(options.headers.get('allow'), /PUT, LOCK, UNLOCK/);
  const listing = await request('/', { method: 'PROPFIND', headers: { depth: '1' } });
  assert.equal(listing.status, 207);
  const body = await listing.text();
  assert.equal((body.match(/<d:response>/g) || []).length, 2);
  assert.match(body, /<d:href>\/tokens\/tokens.json<\/d:href>/);
  assert.doesNotMatch(body, /config.json|old-access|old-refresh|private-setting/);
  const shallow = await request('/', { method: 'PROPFIND', headers: { depth: '0' } });
  assert.equal(((await shallow.text()).match(/<d:response>/g) || []).length, 1);
  for (const route of ['/config.json', '/other.json', '/tokens.json/nested', '/tokens.json%2f..%2fconfig.json', '/TOKENS.JSON']) assert.equal((await request(route)).status, 404);
  for (const method of ['DELETE', 'MKCOL', 'COPY', 'MOVE', 'PROPPATCH']) assert.equal((await request('/tokens.json', { method })).status, 405);
});

test('GET and HEAD expose only the pair; conditional PUT persists locally without changing other settings', async t => {
  const { file, document, request, put, store } = await fixture(t);
  const first = await request('/tokens.json');
  const etag = first.headers.get('etag');
  assert.match(etag, /^"[a-f0-9]{64}"$/);
  assert.deepEqual(await first.json(), { '115open': oldPair });
  const saved = await put(newPair, { 'if-match': etag });
  assert.equal(saved.status, 204);
  const newEtag = saved.headers.get('etag');
  assert.notEqual(newEtag, etag);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { ...document, '115': { ...document['115'], ...newPair } });
  assert.deepEqual(await new TokenManager(new ConfigStore(file)).getTokens(), newPair);
  const head = await request('/tokens.json', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('etag'), newEtag);
  assert.equal(await head.text(), '');
  assert.equal((await request('/tokens.json', { headers: { 'if-none-match': `W/${newEtag}` } })).status, 304);
  assert.equal((await put(oldPair, { 'if-match': etag })).status, 412);
  assert.equal((await put(oldPair, { 'if-match': `W/${newEtag}` })).status, 412);
  assert.equal((await put(oldPair, { 'if-none-match': '*' })).status, 412);
  assert.deepEqual((await store.tokenStore.read()).tokens, newPair);
});

test('malformed, oversized and incomplete writes cannot damage or disclose local configuration', async t => {
  const { file, document, request, put } = await fixture(t);
  for (const pair of [{ accessToken: 'a' }, { ...newPair, refreshToken: '' }, [], null]) assert.equal((await put(pair)).status, 400);
  const malformed = await request('/tokens.json', { method: 'PUT', body: '{"secret-not-for-logs":' });
  assert.equal(malformed.status, 400);
  assert.doesNotMatch(await malformed.text(), /secret-not-for-logs/);
  assert.equal((await request('/tokens.json', { method: 'PUT', body: ' '.repeat(70 * 1024) })).status, 413);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), document);
  await fs.writeFile(file, '{"secret-not-for-logs":');
  const invalid = await request('/tokens.json');
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(await invalid.text(), /secret-not-for-logs/);
});

test('exclusive locks protect PUT, renew and reject stale or negated lock tokens', async t => {
  const { request, put } = await fixture(t);
  const acquired = await request('/tokens.json', { method: 'LOCK', headers: { timeout: 'Second-120' }, body: lockBody });
  assert.equal(acquired.status, 200);
  const token = acquired.headers.get('lock-token');
  assert.match(token, /^<opaquelocktoken:/);
  assert.equal((await request('/tokens.json')).status, 200);
  assert.equal((await put(newPair)).status, 423);
  assert.equal((await put(newPair, { if: `(Not ${token})` })).status, 423);
  assert.equal((await request('/tokens.json', { method: 'LOCK', body: lockBody })).status, 423);
  assert.equal((await put(newPair, { if: `(${token})` })).status, 204);
  const renewed = await request('/tokens.json', { method: 'LOCK', headers: { if: `(${token})`, timeout: 'Second-90' } });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.headers.get('lock-token'), token);
  assert.equal((await request('/tokens.json', { method: 'UNLOCK', headers: { 'lock-token': '<wrong>' } })).status, 409);
  assert.equal((await request('/tokens.json', { method: 'UNLOCK', headers: { 'lock-token': token } })).status, 204);
  assert.equal((await put(oldPair, { if: `(${token})` })).status, 412);
});

test('concurrent writes sharing one lock reject a stale version', async t => {
  const { request, put } = await fixture(t);
  const etag = (await request('/tokens.json')).headers.get('etag');
  const acquired = await request('/tokens.json', { method: 'LOCK', body: lockBody });
  const token = acquired.headers.get('lock-token');
  const headers = { if: `(${token})`, 'if-match': etag };
  const responses = await Promise.all([put(newPair, headers), put({ accessToken: 'other-a', refreshToken: 'other-r' }, headers)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [204, 412]);
});

test('remote WebDAV refresh and the local manager share a lock and rotate once', async t => {
  const { url, manager, store } = await fixture(t);
  const remote = new TokenManager({ tokenStore: new WebDavTokenStore({ url, username: 'tokens', password: 'private-password', lockMode: 'required' }) });
  let refreshes = 0;
  mockPassport(t, async () => { refreshes += 1; return refreshResponse(); });
  assert.deepEqual(await Promise.all([remote.refresh(oldPair.accessToken), manager.refresh(oldPair.accessToken)]), [newPair.accessToken, newPair.accessToken]);
  assert.equal(refreshes, 1);
  assert.deepEqual((await store.tokenStore.read()).tokens, newPair);
});

test('external locks delay local refresh until a remote update has been committed', async t => {
  const { manager, request, put } = await fixture(t);
  let refreshes = 0;
  mockPassport(t, async () => { refreshes += 1; return refreshResponse(); });
  const acquired = await request('/tokens.json', { method: 'LOCK', body: lockBody });
  const token = acquired.headers.get('lock-token');
  const waiting = manager.refresh(oldPair.accessToken);
  assert.equal((await put(newPair, { if: `(${token})` })).status, 204);
  assert.equal((await request('/tokens.json', { method: 'UNLOCK', headers: { 'lock-token': token } })).status, 204);
  assert.equal(await waiting, newPair.accessToken);
  assert.equal(refreshes, 0);
});

test('custom mount paths are listed correctly, and the service is disabled by default', async t => {
  const { request } = await fixture(t, { path: '/private/shared/' });
  const listing = await request('/', { method: 'PROPFIND' });
  assert.match(await listing.text(), /<d:href>\/private\/shared\/tokens.json<\/d:href>/);
  const disabled = await fixture(t, { enabled: false });
  const result = await disabled.request('/tokens.json', { method: 'PROPFIND' });
  assert.equal(result.status, 404);
  assert.equal(result.headers.get('dav'), null);
});
