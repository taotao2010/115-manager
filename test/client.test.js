import assert from 'node:assert/strict';
import test from 'node:test';
import { Open115Client } from '../src/client.js';

test('client resolves decoded paths without decoding literal percent sequences a second time', async t => {
  const client = new Open115Client({ value: { '115': { rootId: '0' } } }, {});
  const folder = { id: '1', name: '100% 目录', isDir: true };
  const file = { id: '2', name: 'literal%20 #?.mp4', isDir: false };
  t.mock.method(client, 'list', async id => id === '0' ? [folder] : [file]);
  assert.equal((await client.resolve('/100% 目录/literal%20 #?.mp4')).id, '2');
});

test('HTTP 401 triggers one refresh and successful retry; repeated expiration does not loop', async t => {
  let token = 'old';
  let refreshes = 0;
  const tokens = {
    getAccessToken: async () => token,
    isExpiredCode: code => Number(code) === 99,
    refresh: async stale => { assert.equal(stale, 'old'); refreshes += 1; token = 'new'; }
  };
  const client = new Open115Client({ value: { '115': {} } }, tokens);
  let expiredAfterRefresh = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.headers.Authorization === 'Bearer old') return new Response('{}', { status: 401 });
    return new Response(JSON.stringify(expiredAfterRefresh ? { state: false, code: 99 } : { state: true, data: { id: '42' } }));
  });
  assert.deepEqual(await client.userInfo(), { id: '42' });
  assert.equal(refreshes, 1);
  token = 'old';
  expiredAfterRefresh = true;
  await assert.rejects(client.userInfo(), error => error.code === 99 && error.status === 502);
  assert.equal(refreshes, 2);
});
