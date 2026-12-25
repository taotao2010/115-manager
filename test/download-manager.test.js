import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DownloadManager } from '../src/download-manager.js';

const download = { url: 'https://example.com/video.mp4', destinationId: '1', destinationPath: '/目标' };
const interrupted = {
  status: 'error', totalLength: '100', completedLength: '50', downloadSpeed: '0',
  errorCode: '6', errorMessage: 'Connection reset'
};

async function manager(t, options = {}) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'manager-download-'));
  const instance = new DownloadManager({
    enabled: true, directory, rpcPort: 6801, rpcSecret: 'test',
    maxConcurrent: 1, connectionsPerServer: 1, removeAfterUpload: false, ...options.config
  }, options.client || { upload: async () => {} });
  t.after(async () => {
    await instance.close();
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  let onPoll;
  let now = Date.now();
  let gid = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', callback => {
    onPoll = callback;
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearInterval', () => {});
  const fixture = {
    instance, calls: [],
    status: { status: 'active', totalLength: '100', completedLength: '50', downloadSpeed: '10' },
    poll: () => onPoll(),
    advance: ms => { now += ms; },
    callsFor: method => fixture.calls.filter(call => call.method === method)
  };
  instance.aria2 = { call: async (method, ...args) => {
    fixture.calls.push({ method, args });
    const result = await options.call?.(method, ...args);
    if (result !== undefined) return result;
    if (method === 'addUri') return 'gid-' + ++gid;
    if (method === 'tellStatus') return fixture.status;
    return {};
  } };
  await instance.init();
  return fixture;
}

test('download manager accepts HTTP links and does not expose local paths', async t => {
  const fixture = await manager(t);
  const task = await fixture.instance.add({ ...download, url: 'https://example.com/video file.mp4' });
  assert.equal(task.status, 'downloading');
  assert.equal(task.fileName, 'video file.mp4');
  assert.equal('localPath' in task, false);
  assert.equal('destinationId' in task, false);
  assert.equal('gid' in task, false);
  assert.equal('retryAt' in task, false);
  const options = fixture.callsFor('addUri')[0].args[1];
  assert.equal(options.continue, 'true');
  assert.equal(options['always-resume'], 'true');
  assert.equal(options['auto-file-renaming'], 'false');
  assert.equal(options['max-tries'], '1');
});

test('download manager rejects non-HTTP protocols', async t => {
  const { instance } = await manager(t);
  await assert.rejects(() => instance.add({ ...download, url: 'file:///etc/passwd' }), /只支持 HTTP\/HTTPS/);
});

test('interrupted downloads reconnect from the same partial file and upload once', async t => {
  const uploads = [];
  const fixture = await manager(t, { client: { upload: async (...args) => { uploads.push(args); } } });
  const { instance } = fixture;
  const task = await instance.add(download);
  const internal = instance.tasks.get(task.id);
  const partial = Buffer.alloc(50, 1);
  await fs.promises.writeFile(internal.localPath, partial);
  await fs.promises.writeFile(internal.localPath + '.aria2', 'resume metadata');

  fixture.status = interrupted;
  await fixture.poll();
  assert.equal(instance.list()[0].status, 'retrying');
  assert.equal(instance.list()[0].progress, 50);
  assert.equal(instance.list()[0].completedSize, 50);
  assert.equal(instance.list()[0].speed, 0);
  assert.match(instance.list()[0].message, /5 秒后重连（1\/5）/);
  assert.equal(fixture.callsFor('removeDownloadResult')[0].args[0], 'gid-1');

  fixture.advance(4999);
  await fixture.poll();
  assert.equal(fixture.callsFor('addUri').length, 1);
  fixture.advance(1);
  await fixture.poll();
  assert.equal(instance.list()[0].status, 'downloading');
  assert.equal(instance.list()[0].progress, 50);
  assert.deepEqual(fixture.callsFor('addUri')[1].args, fixture.callsFor('addUri')[0].args);
  assert.deepEqual(await fs.promises.readFile(internal.localPath), partial);
  assert.equal(await fs.promises.readFile(internal.localPath + '.aria2', 'utf8'), 'resume metadata');

  fixture.status = { status: 'waiting', totalLength: '0', completedLength: '0', downloadSpeed: '0' };
  await fixture.poll();
  assert.equal(instance.list()[0].progress, 50);
  assert.equal(instance.list()[0].totalSize, 100);
  fixture.status = { status: 'complete', totalLength: '100', completedLength: '100', downloadSpeed: '0' };
  await fixture.poll();
  await fixture.poll();
  await instance.uploadQueue;
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].slice(0, 3), [internal.localPath, '1', 'video.mp4']);
  assert.equal(instance.list()[0].status, 'completed');
});

test('initial failures without a known file size are not retried', async t => {
  const fixture = await manager(t);
  const { instance } = fixture;
  for (const size of ['0', undefined]) {
    fixture.status = { ...interrupted, totalLength: size, completedLength: '0' };
    const task = await instance.add(download);
    await fixture.poll();
    const failed = instance.list().find(item => item.id === task.id);
    assert.equal(failed.status, 'error');
    assert.equal(failed.failedStage, 'download');
    assert.equal(failed.retryCount, 0);
    assert.equal(failed.error, 'Connection reset');
  }
  fixture.advance(600000);
  await fixture.poll();
  assert.equal(fixture.callsFor('addUri').length, 2);
});

test('a size learned before interruption is retained when the error reports zero lengths', async t => {
  const fixture = await manager(t);
  await fixture.instance.add(download);
  await fixture.poll();
  fixture.status = { ...interrupted, totalLength: '0', completedLength: '0' };
  await fixture.poll();
  assert.equal(fixture.instance.list()[0].status, 'retrying');
  assert.equal(fixture.instance.list()[0].progress, 50);
  assert.equal(fixture.instance.list()[0].totalSize, 100);
  assert.equal(fixture.instance.list()[0].completedSize, 50);
});

test('transient errors reconnect while permanent errors and removed tasks fail', async t => {
  const fixture = await manager(t);
  for (const code of ['1', '2', '5', '6', '19', '22', '29', '3', '4', '8', '9', '17', '18', '23', '24', '28']) {
    const task = await fixture.instance.add(download);
    fixture.status = { ...interrupted, errorCode: code };
    await fixture.poll();
    const current = fixture.instance.list().find(item => item.id === task.id);
    const transient = ['1', '2', '5', '6', '19', '22', '29'].includes(code);
    assert.equal(current.status, transient ? 'retrying' : 'error', 'aria2 error ' + code);
  }
  const task = await fixture.instance.add(download);
  fixture.status = { ...interrupted, status: 'removed' };
  await fixture.poll();
  assert.equal(fixture.instance.list().find(item => item.id === task.id).status, 'error');
});

test('reconnection uses bounded backoff and manual retry preserves progress and resets the budget', async t => {
  const fixture = await manager(t);
  const { instance } = fixture;
  const task = await instance.add(download);
  fixture.status = interrupted;
  for (const [index, delay] of [5000, 10000, 20000, 40000, 60000].entries()) {
    await fixture.poll();
    assert.equal(instance.list()[0].status, 'retrying');
    assert.equal(instance.list()[0].retryCount, index + 1);
    fixture.advance(delay - 1);
    await fixture.poll();
    assert.equal(fixture.callsFor('addUri').length, index + 1);
    fixture.advance(1);
    await fixture.poll();
    assert.equal(fixture.callsFor('addUri').length, index + 2);
  }
  await fixture.poll();
  assert.equal(instance.list()[0].status, 'error');
  assert.equal(instance.list()[0].failedStage, 'download');
  fixture.advance(600000);
  await fixture.poll();
  assert.equal(fixture.callsFor('addUri').length, 6);

  const retried = await instance.retry(task.id);
  assert.equal(retried.status, 'downloading');
  assert.equal(retried.retryCount, 0);
  assert.equal(retried.progress, 50);
  assert.equal(retried.completedSize, 50);
  assert.equal(retried.totalSize, 100);
  assert.deepEqual(fixture.callsFor('addUri').at(-1).args, fixture.callsFor('addUri')[0].args);
  await fixture.poll();
  assert.equal(instance.list()[0].retryCount, 1);
});

test('automatic reconnection can be disabled', async t => {
  const fixture = await manager(t, { config: { maxRetries: 0 } });
  await fixture.instance.add(download);
  fixture.status = interrupted;
  await fixture.poll();
  assert.equal(fixture.instance.list()[0].status, 'error');
  assert.equal(fixture.instance.list()[0].retryCount, 0);
  fixture.advance(600000);
  await fixture.poll();
  assert.equal(fixture.callsFor('addUri').length, 1);
});

test('failed reconnection submissions count toward the retry limit', async t => {
  let submissions = 0;
  const fixture = await manager(t, {
    config: { maxRetries: 2 },
    call: method => {
      if (method === 'addUri' && ++submissions > 1) throw new Error('RPC connection lost');
    }
  });
  await fixture.instance.add(download);
  fixture.status = interrupted;
  await fixture.poll();
  fixture.advance(5000);
  await fixture.poll();
  assert.equal(fixture.instance.list()[0].status, 'retrying');
  assert.equal(fixture.instance.list()[0].retryCount, 2);
  assert.equal(fixture.instance.list()[0].progress, 50);
  fixture.advance(10000);
  await fixture.poll();
  assert.equal(fixture.instance.list()[0].status, 'error');
  assert.equal(fixture.instance.list()[0].error, 'RPC connection lost');
  assert.equal(submissions, 3);
});

test('a failed manual retry retains an actionable failure and partial progress', async t => {
  let submissions = 0;
  const fixture = await manager(t, {
    config: { maxRetries: 0 },
    call: method => {
      if (method === 'addUri' && ++submissions > 1) throw new Error('RPC connection lost');
    }
  });
  const task = await fixture.instance.add(download);
  fixture.status = interrupted;
  await fixture.poll();
  await assert.rejects(() => fixture.instance.retry(task.id), /RPC connection lost/);
  assert.equal(fixture.instance.list()[0].status, 'error');
  assert.equal(fixture.instance.list()[0].failedStage, 'download');
  assert.equal(fixture.instance.list()[0].error, 'RPC connection lost');
  assert.equal(fixture.instance.list()[0].progress, 50);
});

test('cancelling a task during backoff prevents reconnection and removes its partial data', async t => {
  const fixture = await manager(t);
  const task = await fixture.instance.add(download);
  const directory = fixture.instance.tasks.get(task.id).taskDirectory;
  fixture.status = interrupted;
  await fixture.poll();
  await fixture.instance.cancel(task.id);
  fixture.advance(600000);
  await fixture.poll();
  assert.deepEqual(fixture.instance.list(), []);
  assert.equal(fixture.callsFor('addUri').length, 1);
  await assert.rejects(() => fs.promises.access(directory), { code: 'ENOENT' });
});

test('cancelling during an in-flight reconnection removes the newly created aria2 task', async t => {
  let resolveSubmission;
  let markStarted;
  let submissions = 0;
  const started = new Promise(resolve => { markStarted = resolve; });
  const pending = new Promise(resolve => { resolveSubmission = resolve; });
  const fixture = await manager(t, { call: method => {
    if (method === 'addUri' && ++submissions > 1) {
      markStarted();
      return pending;
    }
  } });
  const task = await fixture.instance.add(download);
  const directory = fixture.instance.tasks.get(task.id).taskDirectory;
  fixture.status = interrupted;
  await fixture.poll();
  fixture.advance(5000);
  const polling = fixture.poll();
  await started;
  await fixture.instance.cancel(task.id);
  resolveSubmission('resumed-gid');
  await polling;
  fixture.advance(600000);
  await fixture.poll();
  assert.deepEqual(fixture.instance.list(), []);
  assert.equal(submissions, 2);
  assert.ok(fixture.callsFor('forceRemove').some(call => call.args[0] === 'resumed-gid'));
  await assert.rejects(() => fs.promises.access(directory), { code: 'ENOENT' });
});

test('overlapping polls do not process a completion or enqueue its upload twice', async t => {
  let resolveStatus;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const pending = new Promise(resolve => { resolveStatus = resolve; });
  let uploads = 0;
  const fixture = await manager(t, {
    client: { upload: async () => { uploads += 1; } },
    call: method => {
      if (method === 'tellStatus') { markStarted(); return pending; }
    }
  });
  await fixture.instance.add(download);
  const polling = fixture.poll();
  await started;
  await fixture.poll();
  resolveStatus({ status: 'complete', totalLength: '100', completedLength: '100' });
  await polling;
  await fixture.instance.uploadQueue;
  assert.equal(fixture.callsFor('tellStatus').length, 1);
  assert.equal(uploads, 1);
});

test('a temporary status RPC failure recovers without duplicating the download', async t => {
  let polls = 0;
  const fixture = await manager(t, { call: method => {
    if (method === 'tellStatus' && ++polls === 1) throw new Error('RPC connection lost');
  } });
  await fixture.instance.add(download);
  await fixture.poll();
  assert.match(fixture.instance.list()[0].message, /下载引擎连接中断/);
  await fixture.poll();
  assert.equal(fixture.instance.list()[0].status, 'downloading');
  assert.equal(fixture.instance.list()[0].message, '下载中');
  assert.equal(fixture.instance.list()[0].progress, 50);
  assert.equal(fixture.callsFor('addUri').length, 1);
});

test('upload failures remain manually retryable without re-downloading the file', async t => {
  let uploads = 0;
  const fixture = await manager(t, { client: { upload: async () => {
    if (++uploads === 1) throw new Error('Upload failed');
  } } });
  const task = await fixture.instance.add(download);
  fixture.status = { status: 'complete', totalLength: '100', completedLength: '100' };
  await fixture.poll();
  await fixture.instance.uploadQueue;
  assert.equal(fixture.instance.list()[0].status, 'error');
  assert.equal(fixture.instance.list()[0].failedStage, 'upload');
  await fixture.instance.retry(task.id);
  await fixture.instance.uploadQueue;
  assert.equal(fixture.instance.list()[0].status, 'completed');
  assert.equal(uploads, 2);
  assert.equal(fixture.callsFor('addUri').length, 1);
});

test('closing the manager prevents a pending reconnection', async t => {
  const fixture = await manager(t);
  await fixture.instance.add(download);
  fixture.status = interrupted;
  await fixture.poll();
  await fixture.instance.close();
  fixture.advance(600000);
  await fixture.poll();
  assert.equal(fixture.callsFor('addUri').length, 1);
  await assert.rejects(() => fixture.instance.add(download), /下载引擎尚未就绪/);
});
