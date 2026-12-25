import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeRemotePath, normalizeRemotePath } from '../src/direct-link.js';

test('unsigned direct-link path normalization and encoding are stable', () => {
  assert.equal(normalizeRemotePath('///电影//示例 01.mkv/'), '/电影/示例 01.mkv');
  assert.equal(encodeRemotePath('/电影/示例 01.mkv'), '/%E7%94%B5%E5%BD%B1/%E7%A4%BA%E4%BE%8B%2001.mkv');
});
