import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/config.js';

const config = () => ({ auth: { enabled: false }, '115': { tokensWebdav: { url: 'https://example.com/private/tokens.json', username: 'u', password: 'p' } } });

async function fixture(t, document = config()) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '115-manager-config-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  await fs.writeFile(file, JSON.stringify(document));
  return { dir, file };
}

test('remote configuration never creates local tokens or rewrites config, paths follow CONFIG_PATH', async t => {
  const { dir, file } = await fixture(t);
  const original = await fs.readFile(file, 'utf8');
  const store = new ConfigStore(file);
  assert.equal(store.value['115'].tokenMode, 'webdav');
  assert.equal(store.tokenStore.url, 'https://example.com/private/tokens.json');
  assert.equal(store.resolvePath(store.value.upload.tempDir), path.join(dir, 'data/uploads'));
  assert.equal(store.value.downloads.maxRetries, 5);
  assert.equal(store.value.downloads.retryDelayMs, 5000);
  assert.equal(store.value.server.port, 2001);
  assert.deepEqual(await fs.readdir(dir), ['config.json']);
  assert.equal(await fs.readFile(file, 'utf8'), original);
});

test('missing remote settings and unsupported token modes fail without creating a fallback', async t => {
  const { dir, file } = await fixture(t, { auth: { enabled: false }, '115': {} });
  assert.throws(() => new ConfigStore(file), /tokensWebdav.url/);
  for (const [options, pattern] of [
    [{ tokenMode: 'invalid' }, /115.tokenMode/],
    [{ tokensFile: 'tokens.json' }, /不支持 115.tokensFile/],
    [{ accessToken: 'local-access', refreshToken: 'local-refresh', tokensWebdav: {} }, /tokensWebdav.url/]
  ]) {
    const document = { ...config(), '115': { ...config()['115'], ...options } };
    await fs.writeFile(file, JSON.stringify(document));
    assert.throws(() => new ConfigStore(file), pattern);
  }
  assert.deepEqual(await fs.readdir(dir), ['config.json']);
});

test('local mode reads credentials from config without requiring WebDAV and validates both tokens', async t => {
  const document = { auth: { enabled: false }, '115': { tokenMode: 'local', accessToken: 'local-access', refreshToken: 'local-refresh' } };
  const { file } = await fixture(t, document);
  const store = new ConfigStore(file);
  assert.equal(store.value['115'].tokenMode, 'local');
  assert.deepEqual((await store.tokenStore.read()).tokens, { accessToken: 'local-access', refreshToken: 'local-refresh' });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), document);
  for (const invalid of [{ refreshToken: '' }, { accessToken: undefined }, { accessToken: ' trailing ' }]) {
    await fs.writeFile(file, JSON.stringify({ ...document, '115': { ...document['115'], ...invalid } }));
    assert.throws(() => new ConfigStore(file), /accessToken|refreshToken/);
  }
});

test('explicit WebDAV mode uses remote settings even when local credentials are present', async t => {
  const document = config();
  Object.assign(document['115'], { tokenMode: 'webdav', accessToken: 'unused-access', refreshToken: 'unused-refresh' });
  const { file } = await fixture(t, document);
  assert.equal(new ConfigStore(file).tokenStore.url, document['115'].tokensWebdav.url);
});

test('configuration errors do not echo secrets, service passwords and numeric bounds are validated', async t => {
  const { file } = await fixture(t);
  await fs.writeFile(file, '{"password":"secret-not-for-logs",');
  assert.throws(() => new ConfigStore(file), error => /不是有效的 JSON/.test(error.message) && !error.message.includes('secret-not-for-logs'));
  for (const [extra, pattern] of [
    [{ auth: { enabled: true, password: '' } }, /auth.password/],
    [{ downloads: { connectionsPerServer: 17 } }, /connectionsPerServer/],
    [{ downloads: { maxRetries: -1 } }, /maxRetries/]
  ]) {
    await fs.writeFile(file, JSON.stringify({ ...config(), ...extra }));
    assert.throws(() => new ConfigStore(file), pattern);
  }
  await fs.writeFile(file, JSON.stringify({ ...config(), downloads: { maxRetries: 0 } }));
  assert.equal(new ConfigStore(file).value.downloads.maxRetries, 0);
});

test('token WebDAV requires local mode, independent credentials and an isolated mount path', async t => {
  const local = { auth: { enabled: false }, '115': { tokenMode: 'local', accessToken: 'a', refreshToken: 'r' }, tokenWebdav: { enabled: true, username: 'tokens', password: 'private' } };
  const { file } = await fixture(t, local);
  assert.equal(new ConfigStore(file).value.tokenWebdav.path, '/tokens');
  for (const [document, pattern] of [
    [{ ...config(), tokenWebdav: local.tokenWebdav }, /只能.*local/],
    [{ ...local, tokenWebdav: { ...local.tokenWebdav, password: '' } }, /非空/],
    [{ ...local, tokenWebdav: { ...local.tokenWebdav, username: 'a:b' } }, /非空/],
    ...['/', '/api/private', '/d', '/app.js', '/a/../b', '/a%2fb', '/a?b', 'tokens'].map(mount => [{ ...local, tokenWebdav: { ...local.tokenWebdav, path: mount } }, /独立目录/])
  ]) {
    await fs.writeFile(file, JSON.stringify(document));
    assert.throws(() => new ConfigStore(file), pattern);
  }
});

test('file WebDAV validates credentials, read-only settings and nonoverlapping mounts', async t => {
  const webdav = { enabled: true, username: 'files', password: 'private' };
  const { file } = await fixture(t, { ...config(), webdav });
  assert.equal(new ConfigStore(file).value.webdav.readOnly, true);
  assert.equal(new ConfigStore(file).value.webdav.path, '/dav');
  for (const fields of [{ password: '' }, { readOnly: 'false' }, { path: '/' }, { path: '/api/files' }, { username: 'a:b' }]) {
    await fs.writeFile(file, JSON.stringify({ ...config(), webdav: { ...webdav, ...fields } }));
    assert.throws(() => new ConfigStore(file), /webdav/);
  }
  const local = { auth: { enabled: false }, '115': { tokenMode: 'local', accessToken: 'a', refreshToken: 'r' }, tokenWebdav: { enabled: true, username: 'tokens', password: 'private' } };
  for (const mount of ['/tokens', '/tokens/files', '/TOKENS']) {
    await fs.writeFile(file, JSON.stringify({ ...local, webdav: { ...webdav, path: mount } }));
    assert.throws(() => new ConfigStore(file), /不能重叠/);
  }
});
