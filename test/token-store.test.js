import assert from 'node:assert/strict';
import test from 'node:test';
import { WebDavTokenStore } from '../src/token-store.js';
import { TokenManager } from '../src/auth.js';
import { davFixture, mockPassport, newPair, oldPair, refreshResponse } from './helpers/dav.js';

test('auto mode supports WebDAV without LOCK or strong ETag; required mode refuses to refresh', async t => {
  const { remote, state } = await davFixture(t, { locking: false, etags: false });
  let refreshes = 0;
  mockPassport(t, async () => { refreshes += 1; return refreshResponse(); });
  await assert.rejects(new TokenManager({ tokenStore: remote({ lockMode: 'required' }) }).refresh(oldPair.accessToken), /令牌锁失败/);
  assert.equal(refreshes, 0);
  assert.equal(await new TokenManager({ tokenStore: remote() }).refresh(oldPair.accessToken), newPair.accessToken);
  assert.equal(refreshes, 1);
  assert.equal(state.calls.find(call => call.method === 'PUT').headers['if-match'], undefined);
});

test('WebDAV writes reject stale versions and preserve external changes', async t => {
  const { remote, state } = await davFixture(t);
  const store = remote({ lockMode: 'off' });
  const original = await store.read();
  state.document['115open'] = { accessToken: 'other-a', refreshToken: 'other-r' };
  state.version += 1;
  await assert.rejects(store.writeTokens(newPair, { expectedEtag: original.etag, expectedTokens: original.tokens }), error => error.status === 412);
  assert.equal(state.document['115open'].accessToken, 'other-a');
  assert.equal(state.calls.filter(call => call.method === 'PUT').length, 0);
});

test('invalid token documents and oversize files fail without echoing credentials', async t => {
  const { remote, state } = await davFixture(t);
  for (const document of [{}, [], { '115open': { accessToken: 'secret', refreshToken: '' } }, { '115open': { accessToken: 'secret', refreshToken: ' bad ' } }]) {
    state.document = document;
    await assert.rejects(remote().read(), error => !error.message.includes('secret'));
  }
  state.document = { '115open': oldPair, padding: 'x'.repeat(65536) };
  await assert.rejects(remote().read(), error => error.status === 413);
});

test('remote URL must name tokens.json and credentials are separate from URL', () => {
  for (const url of ['file:///tmp/tokens.json', 'https://u:p@example.com/tokens.json', 'https://example.com/private/', 'https://example.com/tokens.json#x']) {
    assert.throws(() => new WebDavTokenStore({ url }));
  }
  assert.throws(() => new WebDavTokenStore({ url: 'https://example.com/tokens.json', username: 'u' }), /成对配置/);
});
