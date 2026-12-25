import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DownloadManager } from '../src/download-manager.js';

test('missing aria2 executable reports an initialization error without crashing the HTTP process', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), '115-manager-engine-'));
  const manager = new DownloadManager({ enabled: true, directory, aria2Path: path.join(directory, 'missing-aria2c'), rpcPort: 6801, rpcSecret: 'test', maxConcurrent: 1, connectionsPerServer: 1 }, {});
  manager.aria2 = { call: async () => { throw new Error('not running'); } };
  t.after(async () => { await manager.close(); await fs.rm(directory, { recursive: true, force: true }); });
  await assert.rejects(manager.init(), /确认已安装 aria2/);
  assert.equal(Boolean(manager.ready), false);
});
