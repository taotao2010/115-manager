import assert from 'node:assert/strict';
import http from 'node:http';
import { WebDavTokenStore } from '../../src/token-store.js';

export const oldPair = { accessToken: 'old-access', refreshToken: 'old-refresh' };
export const newPair = { accessToken: 'new-access', refreshToken: 'new-refresh' };
export const nativeFetch = globalThis.fetch;

export async function davFixture(t, { locking = true, etags = true } = {}) {
  const state = {
    document: { '115open': { ...oldPair, appId: 'keep-app' }, other: { nested: ['keep'] } },
    version: 1, lock: null, putFailures: 0, calls: [], available: true, dropPutResponse: false
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    state.calls.push({ method: req.method, headers: req.headers, body });
    if (!state.available) { res.writeHead(503).end(); return; }
    if (req.headers.authorization !== `Basic ${Buffer.from('u:p').toString('base64')}`) { res.writeHead(401).end(); return; }
    if (req.method === 'GET') {
      if (etags) res.setHeader('ETag', `"${state.version}"`);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(state.document));
    } else if (req.method === 'LOCK') {
      if (!locking) { res.writeHead(405).end(); return; }
      if (state.lock) { res.writeHead(423).end(); return; }
      state.lock = '<opaquelocktoken:test>';
      res.writeHead(200, { 'Lock-Token': state.lock, Timeout: 'Second-120' }).end();
    } else if (req.method === 'UNLOCK') {
      assert.equal(req.headers['lock-token'], state.lock);
      state.lock = null;
      res.writeHead(204).end();
    } else if (req.method === 'PUT') {
      if (state.putFailures-- > 0) { res.writeHead(503).end(); return; }
      if (state.lock && req.headers.if !== `(${state.lock})`) { res.writeHead(423).end(); return; }
      if (etags && req.headers['if-match'] !== `"${state.version}"`) { res.writeHead(412).end(); return; }
      state.document = JSON.parse(body);
      state.version += 1;
      if (state.dropPutResponse) { state.dropPutResponse = false; req.socket.destroy(); return; }
      res.writeHead(204).end();
    } else res.writeHead(405).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/tokens.json`;
  return { state, remote: (options = {}) => new WebDavTokenStore({ url, username: 'u', password: 'p', ...options }) };
}

export function mockPassport(t, handler) {
  const previous = globalThis.fetch;
  globalThis.fetch = (url, options) => String(url).startsWith('https://passportapi.115.com/') ? handler(url, options) : nativeFetch(url, options);
  t.after(() => { globalThis.fetch = previous; });
}

export const refreshResponse = (pair = newPair) => new Response(JSON.stringify({ code: 0, data: { access_token: pair.accessToken, refresh_token: pair.refreshToken } }), { headers: { 'content-type': 'application/json' } });
