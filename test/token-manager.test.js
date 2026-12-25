import assert from 'node:assert/strict';
import test from 'node:test';
import { TokenManager } from '../src/auth.js';
import { Open115Client } from '../src/client.js';
import { davFixture, mockPassport, nativeFetch, newPair, oldPair, refreshResponse } from './helpers/dav.js';

test('parallel requests and separate WebDAV clients rotate once, preserving other document fields', async t => {
  const { remote, state } = await davFixture(t);
  const managers = [new TokenManager({ tokenStore: remote() }), new TokenManager({ tokenStore: remote() })];
  let refreshes = 0;
  mockPassport(t, async (url, options) => {
    refreshes += 1;
    assert.equal(options.body.get('refresh_token'), oldPair.refreshToken);
    return refreshResponse();
  });
  assert.deepEqual(await Promise.all(Array.from({ length: 8 }, (_, i) => managers[i % 2].refresh(oldPair.accessToken))), Array(8).fill(newPair.accessToken));
  assert.equal(refreshes, 1);
  assert.deepEqual(state.document, { '115open': { ...newPair, appId: 'keep-app' }, other: { nested: ['keep'] } });
  assert.equal(state.lock, null);
  const put = state.calls.find(call => call.method === 'PUT');
  assert.equal(put.headers['if-match'], '"1"');
  assert.equal(put.headers.if, '(<opaquelocktoken:test>)');
  state.document['115open'] = { accessToken: 'external-a', refreshToken: 'external-r' };
  state.version += 1;
  assert.equal(await managers[0].getAccessToken(), 'external-a');
  assert.equal(await managers[1].refresh(newPair.accessToken), 'external-a');
  assert.equal(refreshes, 1);
});

test('expired 115 request refreshes, synchronizes WebDAV, then retries with the new access token', async t => {
  const { remote, state } = await davFixture(t);
  const manager = new TokenManager({ tokenStore: remote() });
  const client = new Open115Client({ value: { '115': { requestIntervalMs: 0 } } }, manager);
  const previous = globalThis.fetch;
  let refreshes = 0;
  const used = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://passportapi.115.com/')) { refreshes += 1; return refreshResponse(); }
    if (String(url).startsWith('https://proapi.115.com/')) {
      used.push(options.headers.Authorization);
      if (options.headers.Authorization === 'Bearer old-access') return new Response(JSON.stringify({ state: false, code: 99 }));
      assert.equal(state.document['115open'].refreshToken, newPair.refreshToken);
      return new Response(JSON.stringify({ state: true, data: { user_id: '42' } }));
    }
    return nativeFetch(url, options);
  };
  t.after(() => { globalThis.fetch = previous; });
  assert.deepEqual(await client.userInfo(), { user_id: '42' });
  assert.equal(refreshes, 1);
  assert.deepEqual(used, ['Bearer old-access', 'Bearer new-access']);
});

test('failed WebDAV synchronization retains the rotated pair in memory and retries without a second refresh', async t => {
  const { remote, state } = await davFixture(t);
  const manager = new TokenManager({ tokenStore: remote() });
  let refreshes = 0;
  mockPassport(t, async () => { refreshes += 1; return refreshResponse(); });
  state.putFailures = 3;
  await assert.rejects(manager.refresh(oldPair.accessToken), /同步到 WebDAV 失败/);
  assert.equal(refreshes, 1);
  assert.equal(state.document['115open'].accessToken, oldPair.accessToken);
  assert.equal(state.lock, null);
  assert.deepEqual(await manager.getTokens(), newPair);
  assert.equal(refreshes, 1);
  assert.equal(manager.pending, null);
});

test('lost PUT response is recognized through ETag conflict and does not rotate tokens twice', async t => {
  const { remote, state } = await davFixture(t);
  state.dropPutResponse = true;
  const manager = new TokenManager({ tokenStore: remote() });
  let refreshes = 0;
  mockPassport(t, async () => { refreshes += 1; return refreshResponse(); });
  assert.equal(await manager.refresh(oldPair.accessToken), newPair.accessToken);
  assert.equal(refreshes, 1);
  assert.equal(state.version, 2);
});

test('refresh rejection and WebDAV outage propagate without exposing or overwriting tokens', async t => {
  const { remote, state } = await davFixture(t);
  const manager = new TokenManager({ tokenStore: remote() });
  mockPassport(t, async () => new Response(JSON.stringify({ code: 401, message: 'do-not-echo-token' })));
  await assert.rejects(manager.refresh(oldPair.accessToken), error => /需重新授权/.test(error.message) && !error.message.includes('do-not-echo-token'));
  assert.equal(state.document['115open'].refreshToken, oldPair.refreshToken);
  assert.equal(state.calls.filter(call => call.method === 'PUT').length, 0);
  state.available = false;
  await assert.rejects(manager.getAccessToken(), /读取 WebDAV tokens.json 失败/);
});
