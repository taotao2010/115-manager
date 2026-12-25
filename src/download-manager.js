import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Aria2 from 'aria2';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// aria2: unknown, timeout, low speed, network, DNS, HTTP response, temporary server error.
const RETRYABLE_DOWNLOAD_ERRORS = new Set(['1', '2', '5', '6', '19', '22', '29']);
// Keep retries in the manager so unknown-size downloads fail on their first attempt.
const DOWNLOAD_OPTIONS = {
  continue: 'true', 'always-resume': 'true', 'auto-file-renaming': 'false',
  'max-tries': '1', 'connect-timeout': '15', timeout: '30'
};

export class DownloadManager {
  constructor(config, client) {
    this.config = config;
    this.client = client;
    this.tasks = new Map();
    this.aria2 = new Aria2({ host: '127.0.0.1', port: config.rpcPort, secret: config.rpcSecret, path: '/jsonrpc' });
    this.process = null;
    this.pollTimer = null;
    this.polling = false;
    this.closed = false;
    this.maxRetries = config.maxRetries ?? 5;
    this.retryDelayMs = config.retryDelayMs ?? 5000;
    this.uploadQueue = Promise.resolve();
  }

  async init() {
    if (!this.config.enabled) return;
    await fs.promises.mkdir(this.config.directory, { recursive: true });
    try { await this.aria2.call('getVersion'); }
    catch { await this.#startAria2(); }
    this.pollTimer = setInterval(() => this.#poll().catch(error => console.error('[downloads] poll:', error.message)), 1000);
    this.pollTimer.unref();
    this.ready = true;
  }

  async #startAria2() {
    const args = [
      '--enable-rpc=true', '--rpc-listen-all=false', `--rpc-listen-port=${this.config.rpcPort}`,
      `--rpc-secret=${this.config.rpcSecret}`, `--dir=${this.config.directory}`,
      `--max-concurrent-downloads=${this.config.maxConcurrent}`,
      `--max-connection-per-server=${this.config.connectionsPerServer}`,
      `--split=${this.config.connectionsPerServer}`, '--min-split-size=4M', '--continue=true',
      '--auto-file-renaming=false', '--allow-overwrite=true', '--console-log-level=warn'
    ];
    this.process = spawn(this.config.aria2Path, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let startupError;
    this.process.on('error', error => { startupError = error; });
    this.process.stdout.on('data', data => console.log(`[aria2] ${String(data).trim()}`));
    this.process.stderr.on('data', data => console.error(`[aria2] ${String(data).trim()}`));
    this.process.on('exit', code => { console.log(`[aria2] exited (${code})`); this.process = null; });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await wait(250);
      if (startupError) throw new Error('aria2c 启动失败，请确认已安装 aria2 并检查 downloads.aria2Path');
      try { await this.aria2.call('getVersion'); return; } catch {}
    }
    throw new Error('aria2c 启动失败，请确认已安装 aria2');
  }

  list() {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt).map(task => publicTask(task));
  }

  async add({ url, destinationId, destinationPath, fileName }) {
    if (!this.config.enabled || !this.ready) throw Object.assign(new Error('下载引擎尚未就绪'), { status: 503 });
    let parsed;
    try { parsed = new URL(url); } catch { throw Object.assign(new Error('下载链接格式无效'), { status: 400 }); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw Object.assign(new Error('只支持 HTTP/HTTPS 下载链接'), { status: 400 });
    const id = randomUUID();
    const name = safeFileName(fileName || decodeURIComponent(parsed.pathname.split('/').pop() || '') || `download-${id}`);
    const taskDirectory = path.join(this.config.directory, id);
    const localPath = path.join(taskDirectory, name);
    const task = {
      id, url, fileName: name, localPath, taskDirectory, destinationId, destinationPath,
      status: 'waiting', message: '正在加入下载队列', progress: 0, uploadProgress: 0,
      speed: 0, totalSize: 0, completedSize: 0, gid: '', createdAt: Date.now(), error: '',
      retryCount: 0, retryAt: 0
    };
    this.tasks.set(id, task);
    try {
      console.log(`[downloads:${id}] add url=${url} file=${name} destination=${destinationPath}(${destinationId})`);
      await this.#startDownload(task, '下载中');
    } catch (error) {
      this.#failDownload(task, error.message);
      task.message = `添加失败: ${error.message}`;
    }
    return publicTask(task);
  }

  async cancel(id) {
    const task = this.#get(id);
    task.cancelled = true;
    if (task.gid && ['waiting', 'downloading', 'paused'].includes(task.status)) {
      await this.aria2.call('forceRemove', task.gid).catch(() => {});
      await this.aria2.call('removeDownloadResult', task.gid).catch(() => {});
    }
    await fs.promises.rm(task.taskDirectory, { recursive: true, force: true });
    this.tasks.delete(id);
  }

  async retry(id) {
    const task = this.#get(id);
    if (task.status !== 'error') throw new Error('只能重试失败任务');
    const failedStage = task.failedStage;
    task.error = ''; task.message = ''; task.failedStage = '';
    task.uploadProgress = 0;
    if (failedStage === 'upload') {
      task.status = 'upload_waiting'; task.message = '等待重试上传到 115';
      this.#enqueueUpload(task);
      return publicTask(task);
    }
    task.retryCount = 0; task.retryAt = 0; task.speed = 0;
    task.status = 'waiting'; task.message = '正在重新连接';
    try { await this.#startDownload(task, '断点续传中'); }
    catch (error) { this.#failDownload(task, error.message); throw error; }
    return publicTask(task);
  }

  async #startDownload(task, message) {
    if (task.cancelled || this.closed) return;
    await fs.promises.mkdir(task.taskDirectory, { recursive: true });
    if (task.cancelled || this.closed) {
      if (task.cancelled) await fs.promises.rm(task.taskDirectory, { recursive: true, force: true });
      return;
    }
    const gid = await this.aria2.call('addUri', [task.url], {
      ...DOWNLOAD_OPTIONS, out: task.fileName, dir: task.taskDirectory
    });
    if (task.cancelled || this.closed) {
      await this.aria2.call('forceRemove', gid).catch(() => {});
      await this.aria2.call('removeDownloadResult', gid).catch(() => {});
      if (task.cancelled) await fs.promises.rm(task.taskDirectory, { recursive: true, force: true });
      return;
    }
    task.gid = gid; task.retryAt = 0; task.error = ''; task.failedStage = '';
    task.status = 'downloading'; task.message = message;
  }

  #failDownload(task, message) {
    if (task.cancelled || this.closed) return;
    task.status = 'error'; task.failedStage = 'download'; task.error = message; task.message = message;
    task.speed = 0; task.retryAt = 0;
  }

  #scheduleRetry(task, message) {
    if (task.cancelled || this.closed) return;
    if (!(task.totalSize > 0) || task.retryCount >= this.maxRetries) {
      this.#failDownload(task, message);
      return;
    }
    task.retryCount += 1;
    const delay = Math.min(this.retryDelayMs * 2 ** (task.retryCount - 1), 60000);
    task.status = 'retrying'; task.error = message; task.speed = 0;
    task.retryAt = Date.now() + delay;
    task.message = `${Math.ceil(delay / 1000)} 秒后重连（${task.retryCount}/${this.maxRetries}）`;
    console.log(`[downloads:${task.id}] reconnect ${task.retryCount}/${this.maxRetries} in ${delay}ms: ${message}`);
  }

  async #poll() {
    if (this.polling || this.closed) return;
    this.polling = true;
    try {
      const active = [...this.tasks.values()].filter(task => task.status === 'retrying' || (task.gid && ['waiting', 'downloading'].includes(task.status)));
      await Promise.all(active.map(task => this.#pollTask(task)));
    } finally { this.polling = false; }
  }

  async #pollTask(task) {
    if (task.cancelled || this.closed) return;
    if (task.status === 'retrying') {
      const remaining = task.retryAt - Date.now();
      if (remaining > 0) {
        task.message = `${Math.ceil(remaining / 1000)} 秒后重连（${task.retryCount}/${this.maxRetries}）`;
        return;
      }
      task.status = 'waiting'; task.message = `正在重连（${task.retryCount}/${this.maxRetries}）`;
      try { await this.#startDownload(task, '断点续传中'); }
      catch (error) { this.#scheduleRetry(task, error.message); }
      return;
    }
    let status;
    try { status = await this.aria2.call('tellStatus', task.gid, ['status', 'totalLength', 'completedLength', 'downloadSpeed', 'errorCode', 'errorMessage']); }
    catch {
      if (!task.cancelled && !this.closed) { task.speed = 0; task.message = '下载引擎连接中断，正在重连'; }
      return;
    }
    if (task.cancelled || this.closed) return;
    const totalSize = Number(status.totalLength || 0);
    // Requeued tasks can report zero lengths before loading their resume data.
    if (totalSize > 0 || !task.totalSize) {
      task.totalSize = totalSize;
      task.completedSize = Number(status.completedLength || 0);
      task.progress = task.totalSize ? Math.round(task.completedSize / task.totalSize * 100) : 0;
    }
    task.speed = Number(status.downloadSpeed || 0);
    if (status.status === 'active' || status.status === 'waiting') {
      task.status = status.status === 'active' ? 'downloading' : 'waiting';
      task.message = task.status === 'downloading' ? '下载中' : '等待下载';
    } else if (status.status === 'complete') {
      console.log(`[downloads:${task.id}] download completed file=${task.fileName} size=${task.totalSize}`);
      task.progress = 100; task.status = 'upload_waiting'; task.message = '等待上传到 115';
      const completedGid = task.gid; task.gid = '';
      await this.aria2.call('removeDownloadResult', completedGid).catch(() => {});
      this.#enqueueUpload(task);
    } else if (status.status === 'error' || status.status === 'removed') {
      console.error(`[downloads:${task.id}] download failed: ${status.errorMessage || status.status}`);
      const failedGid = task.gid; task.gid = '';
      const message = status.errorMessage || '下载失败';
      if (status.status === 'error' && RETRYABLE_DOWNLOAD_ERRORS.has(String(status.errorCode))) this.#scheduleRetry(task, message);
      else this.#failDownload(task, message);
      await this.aria2.call('removeDownloadResult', failedGid).catch(() => {});
    }
  }

  #enqueueUpload(task) {
    this.uploadQueue = this.uploadQueue.then(async () => {
      if (task.cancelled || task.status !== 'upload_waiting') return;
      task.status = 'uploading'; task.message = `上传到 ${task.destinationPath}`;
      console.log(`[downloads:${task.id}] upload start file=${task.fileName} destination=${task.destinationPath}(${task.destinationId})`);
      try {
        await this.client.upload(task.localPath, task.destinationId, task.fileName, progress => { task.uploadProgress = progress; });
        task.uploadProgress = 100; task.status = 'completed'; task.message = '已上传到 115';
        console.log(`[downloads:${task.id}] upload completed file=${task.fileName} destination=${task.destinationPath}`);
        if (this.config.removeAfterUpload) await fs.promises.rm(task.taskDirectory, { recursive: true, force: true });
      } catch (error) {
        console.error(`[downloads:${task.id}] upload failed: ${error.stack || error.message}`);
        task.status = 'error'; task.failedStage = 'upload'; task.error = error.message; task.message = `上传失败: ${error.message}`;
      }
    }).catch(error => console.error('[downloads] upload queue:', error));
  }

  #get(id) {
    const task = this.tasks.get(id);
    if (!task) throw Object.assign(new Error('任务不存在'), { status: 404 });
    return task;
  }

  async close() {
    this.closed = true; this.ready = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.process) this.process.kill('SIGTERM');
  }
}

function safeFileName(value) {
  const name = String(value).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+$/, '_').trim();
  return name.slice(0, 240) || `download-${Date.now()}`;
}

function publicTask({ localPath, taskDirectory, gid, destinationId, cancelled, retryAt, ...task }) { return task; }

async function fileExists(filePath) {
  try { await fs.promises.access(filePath); return true; } catch { return false; }
}
