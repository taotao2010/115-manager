import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/config.js';
import { TokenManager } from '../src/auth.js';
import { Open115Client } from '../src/client.js';
import { mockPassport, newPair, oldPair, refreshResponse } from './helpers/dav.js';

async function fixture(t) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), '115-manager-local-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'custom-config.json');
  const document = { auth: { enabled: false }, '115': { tokenMode: 'local', ...oldPair, rootId: '42', requestIntervalMs: 0 }, extra: { keep: ['value'] } };
  await fs.promises.writeFile(file, JSON.stringify(document));
  return { directory, file, document, store: new ConfigStore(file) };
}

test('parallel local refreshes rotate once, atomically preserve config and survive a restart', async t => {
  const { directory, file, document, store } = await fixture(t);
  const managers = [new TokenManager(store), new TokenManager(new ConfigStore(file))];
  let refreshes = 0;
  mockPassport(t, async (url, options) => {
    refreshes += 1;
    assert.equal(options.body.get('refresh_token'), oldPair.refreshToken);
    return refreshResponse();
  });
  assert.deepEqual(await Promise.all(Array.from({ length: 8 }, (_, i) => managers[i % 2].refresh(oldPair.accessToken))), Array(8).fill(newPair.accessToken));
  assert.equal(refreshes, 1);
  assert.deepEqual(JSON.parse(await fs.promises.readFile(file, 'utf8')), { ...document, '115': { ...document['115'], ...newPair } });
  assert.deepEqual(await new TokenManager(new ConfigStore(file)).getTokens(), newPair);
  assert.deepEqual(await fs.promises.readdir(directory), ['custom-config.json']);
  if (process.platform !== 'win32') assert.equal((await fs.promises.stat(file)).mode & 0o777, 0o600);
});

test('expired local API request persists refreshed tokens before retrying', async t => {
  const { file, store } = await fixture(t);
  const client = new Open115Client(store, new TokenManager(store));
  const used = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('https://passportapi.115.com/')) return refreshResponse();
    assert.ok(String(url).startsWith('https://proapi.115.com/'));
    used.push(options.headers.Authorization);
    if (options.headers.Authorization === 'Bearer old-access') return new Response('{}', { status: 401 });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))['115'].refreshToken, newPair.refreshToken);
    return new Response(JSON.stringify({ state: true, data: { user_id: '42' } }));
  });
  assert.deepEqual(await client.userInfo(), { user_id: '42' });
  assert.deepEqual(used, ['Bearer old-access', 'Bearer new-access']);
});

test('local reads see external edits and stale writes preserve changed config', async t => {
  const { file, document, store } = await fixture(t);
  const before = await store.tokenStore.read();
  const edited = { ...document, '115': { ...document['115'], accessToken: 'external-a', refreshToken: 'external-r' }, extra: { keep: ['edited'] } };
  await fs.promises.writeFile(file, JSON.stringify(edited));
  assert.equal(await new TokenManager(store).getAccessToken(), 'external-a');
  await assert.rejects(store.tokenStore.writeTokens(newPair, { expectedEtag: before.etag, expectedTokens: before.tokens }), error => error.status === 412);
  assert.deepEqual(JSON.parse(await fs.promises.readFile(file, 'utf8')), edited);
});

test('failed local write retains the rotated pair and retries synchronization without refreshing twice', async t => {
  const { directory, file, store } = await fixture(t);
  const manager = new TokenManager(store);
  let refreshes = 0;
  mockPassport(t, async () => { refreshes += 1; return refreshResponse(); });
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('secret-not-for-logs'); });
  await assert.rejects(manager.refresh(oldPair.accessToken), error => /同步到 本地 config.json 失败/.test(error.message) && !error.message.includes('secret-not-for-logs'));
  assert.equal(JSON.parse(await fs.promises.readFile(file, 'utf8'))['115'].refreshToken, oldPair.refreshToken);
  assert.deepEqual(await fs.promises.readdir(directory), ['custom-config.json']);
  rename.mock.restore();
  assert.deepEqual(await manager.getTokens(), newPair);
  assert.equal(refreshes, 1);
  assert.equal(manager.pending, null);
});

test('invalid local config and a mode switch fail without exposing credentials or using another source', async t => {
  const { file, document, store } = await fixture(t);
  await fs.promises.writeFile(file, '{"password":"secret-not-for-logs",');
  await assert.rejects(store.tokenStore.read(), error => /不是有效的 JSON/.test(error.message) && !error.message.includes('secret-not-for-logs'));
  await fs.promises.writeFile(file, JSON.stringify({ ...document, '115': { ...document['115'], tokenMode: 'webdav' } }));
  await assert.rejects(store.tokenStore.read(), /重启服务/);
});
