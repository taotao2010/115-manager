import assert from 'node:assert/strict';
import test from 'node:test';
import { passwordAuth } from '../src/http.js';

function response() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    set(name, value) { this.headers[name] = value; return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
    end() { return this; }
  };
}

test('password auth creates a session without a username', () => {
  const auth = passwordAuth({ enabled: true, password: 'secret' });
  const loginResponse = response();
  auth.login({ body: { password: 'secret' }, headers: {}, secure: false }, loginResponse);
  assert.equal(loginResponse.statusCode, 204);
  assert.match(loginResponse.headers['Set-Cookie'], /^manager_session=/);
  assert.doesNotMatch(loginResponse.headers['Set-Cookie'], /Secure/);

  const cookie = loginResponse.headers['Set-Cookie'].split(';')[0];
  let nextCalled = false;
  auth.require({ headers: { cookie } }, response(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('password auth rejects a bad password and missing session', () => {
  const auth = passwordAuth({ enabled: true, password: 'secret' });
  const loginResponse = response();
  auth.login({ body: { password: 'wrong' }, headers: {}, secure: false }, loginResponse);
  assert.equal(loginResponse.statusCode, 401);
  assert.deepEqual(loginResponse.body, { error: '密码错误' });

  const protectedResponse = response();
  auth.require({ headers: {} }, protectedResponse, () => assert.fail('must not authenticate'));
  assert.equal(protectedResponse.statusCode, 401);
  assert.deepEqual(protectedResponse.body, { error: '请先登录' });

  const malformedCookieResponse = response();
  auth.require({ headers: { cookie: 'manager_session=%E0%A4%A' } }, malformedCookieResponse, () => assert.fail('must not authenticate'));
  assert.equal(malformedCookieResponse.statusCode, 401);
});
