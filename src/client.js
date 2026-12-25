import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import OSS from 'ali-oss';

const API = 'https://proapi.115.com';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class Open115Client {
  constructor(configStore, tokenManager) {
    this.store = configStore;
    this.tokens = tokenManager;
    this.lastRequestAt = 0;
    this.rateQueue = Promise.resolve();
  }

  async #rateLimit() {
    const interval = Math.max(0, Number(this.store.value['115'].requestIntervalMs) || 0);
    const ticket = this.rateQueue.then(async () => {
      const wait = interval - (Date.now() - this.lastRequestAt);
      if (wait > 0) await sleep(wait);
      this.lastRequestAt = Date.now();
    });
    this.rateQueue = ticket.catch(() => {});
    return ticket;
  }

  async request(endpoint, { method = 'GET', query, form, raw = false, ua, retry = false } = {}) {
    const url = new URL(endpoint, API);
    if (query) for (const [key, value] of Object.entries(query)) if (value !== '' && value != null) url.searchParams.set(key, String(value));
    const accessToken = await this.tokens.getAccessToken();
    if (!accessToken) throw new Error('缺少 115 accessToken，请检查当前令牌模式的配置');
    await this.#rateLimit();
    const headers = { Authorization: `Bearer ${accessToken}`, 'User-Agent': ua || '115-manager/1.0' };
    let body;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(Object.entries(form).filter(([, value]) => value !== '' && value != null));
    }
    const response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.state) {
      if (!retry && (response.status === 401 || this.tokens.isExpiredCode(payload.code))) {
        await this.tokens.refresh(accessToken);
        return this.request(endpoint, { method, query, form, raw, ua, retry: true });
      }
      throw Object.assign(new Error(payload.message || `115 API 错误 ${payload.code ?? response.status}`), { code: payload.code, status: response.ok ? 502 : response.status });
    }
    return raw ? payload : payload.data;
  }

  async userInfo() { return this.request('/open/user/info'); }

  async list(parentId) {
    const cfg = this.store.value['115'];
    const all = [];
    let offset = 0;
    do {
      const result = await this.request('/open/ufile/files', { raw: true, query: {
        cid: parentId, limit: cfg.pageSize, offset, asc: cfg.orderDirection === 'asc' ? 1 : 0,
        o: cfg.orderBy, show_dir: 1
      }});
      all.push(...(result.data || []));
      if (all.length >= Number(result.count || 0)) break;
      offset += cfg.pageSize;
    } while (true);
    return all.map(normalizeItem);
  }

  async resolve(remotePath) {
    const clean = String(remotePath || '/').replace(/\\/g, '/').replace(/\/+$/g, '') || '/';
    let current = { id: String(this.store.value['115'].rootId), parentId: '', name: '', isDir: true, path: '/' };
    if (clean === '/') return current;
    for (const segment of clean.split('/').filter(Boolean)) {
      const children = await this.list(current.id);
      const next = children.find(item => item.name === segment);
      if (!next) return null;
      current = next;
    }
    return current;
  }

  mkdir(parentId, name) { return this.request('/open/folder/add', { method: 'POST', form: { pid: parentId, file_name: name } }); }
  rename(id, name) { return this.request('/open/ufile/update', { method: 'POST', form: { file_id: id, file_name: name } }); }
  move(ids, parentId) { return this.request('/open/ufile/move', { method: 'POST', form: { file_ids: ids, to_cid: parentId } }); }
  copy(ids, parentId) { return this.request('/open/ufile/copy', { method: 'POST', form: { file_id: ids, pid: parentId, no_dupli: '1' } }); }
  remove(ids, parentId) { return this.request('/open/ufile/delete', { method: 'POST', form: { file_ids: ids, parent_id: parentId } }); }

  async download(item, userAgent) {
    const result = await this.request('/open/ufile/downurl', { method: 'POST', form: { pick_code: item.pickCode }, ua: userAgent });
    const found = result[item.id] || Object.values(result)[0];
    if (!found?.url?.url) throw new Error('115 未返回下载地址');
    return found.url.url;
  }

  async upload(localPath, parentId, fileName, onProgress = () => {}) {
    const stat = await fs.promises.stat(localPath);
    const [sha1, preId] = await Promise.all([hashFile(localPath), hashFile(localPath, Math.min(stat.size, 128 * 1024))]);
    let init = await this.#uploadInit(parentId, fileName, stat.size, sha1, preId);
    if (init.status === 2) return { rapid: true };
    if ([6, 7, 8].includes(init.status)) {
      const [start, end] = String(init.sign_check).split('-').map(Number);
      const signVal = await hashFileRange(localPath, start, end - start + 1);
      init = await this.#uploadInit(parentId, fileName, stat.size, sha1, preId, init.sign_key, signVal);
      if (init.status === 2) return { rapid: true };
    }
    const token = await this.request('/open/upload/get_token');
    const region = normalizeOssRegion(token.endpoint);
    console.log(`[upload] init file=${fileName} size=${stat.size} parent=${parentId} bucket=${init.bucket} region=${region} object=${init.object}`);
    const oss = new OSS({
      region,
      accessKeyId: token.AccessKeyId,
      accessKeySecret: token.AccessKeySecret,
      stsToken: token.SecurityToken,
      refreshSTSToken: async () => {
        const fresh = await this.request('/open/upload/get_token');
        return { accessKeyId: fresh.AccessKeyId, accessKeySecret: fresh.AccessKeySecret, stsToken: fresh.SecurityToken };
      },
      refreshSTSTokenInterval: 4 * 60 * 1000,
      bucket: init.bucket,
      secure: true,
      timeout: 7200000
    });
    const callback = normalizeOssCallback(init.callback);
    console.log(`[upload] put start file=${fileName} size=${stat.size}`);
    const result = await oss.put(init.object, localPath, { callback, timeout: 7200000 });
    onProgress(100);
    const callbackResult = normalizeCallbackResult(result.data);
    console.log(`[upload] OSS completed file=${fileName} callback=${JSON.stringify(callbackResult)}`);
    if (callbackResult?.state === false) {
      throw new Error(`115 回调失败: ${callbackResult.message || '未知错误'}${callbackResult.code != null ? ` (code: ${callbackResult.code})` : ''}`);
    }
    const uploaded = await this.#waitForUploadedFile(parentId, fileName, stat.size, sha1);
    if (!uploaded) throw new Error(`OSS 上传完成，但未在 115 目标目录找到文件: ${fileName}`);
    console.log(`[upload] verified file=${fileName} id=${uploaded.id} parent=${parentId}`);
    return { rapid: false };
  }

  async #waitForUploadedFile(parentId, fileName, size, sha1) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (attempt) await sleep(1000);
      const files = await this.list(parentId);
      const found = files.find(item => !item.isDir && item.name === fileName && item.size === size && (!item.sha1 || item.sha1.toLowerCase() === sha1.toLowerCase()));
      if (found) return found;
    }
    return null;
  }

  #uploadInit(parentId, fileName, size, sha1, preId, signKey = '', signVal = '') {
    return this.request('/open/upload/init', { method: 'POST', form: {
      file_name: fileName, file_size: size, target: `U_1_${parentId}`, fileid: sha1.toUpperCase(),
      preid: preId.toUpperCase(), topupload: '0', sign_key: signKey, sign_val: signVal.toUpperCase()
    }});
  }
}

function normalizeOssRegion(value) {
  let endpoint = String(value ?? '').trim();
  for (let i = 0; i < 2 && /%22|%27|%3A|%2F/i.test(endpoint); i += 1) {
    try { endpoint = decodeURIComponent(endpoint); } catch { break; }
  }
  endpoint = endpoint.trim().replace(/^['"]+|['"]+$/g, '').replace(/\/+$/, '');
  if (!endpoint) throw new Error('115 未返回上传 endpoint');
  if (/^https?:\/\//i.test(endpoint)) endpoint = new URL(endpoint).host;
  endpoint = endpoint.replace(/^https?:\/\//i, '').split('/')[0].replace(/\.aliyuncs\.com$/i, '');
  if (!endpoint || endpoint.includes(':') || endpoint.includes('"')) throw new Error(`115 上传 endpoint 无效: ${endpoint}`);
  return endpoint;
}

function normalizeOssCallback(value) {
  const data = Array.isArray(value) ? value[0] : value;
  if (!data?.callback) return undefined;
  const callback = parseJsonObject(data.callback, 'callback');
  const variables = parseJsonObject(data.callback_var || '{}', 'callback_var');
  const customValue = {};
  for (const [key, item] of Object.entries(variables)) customValue[key.replace(/^x:/, '')] = item;
  return {
    url: callback.callbackUrl,
    host: callback.callbackHost || '',
    body: callback.callbackBody,
    contentType: callback.callbackBodyType || 'application/x-www-form-urlencoded',
    customValue
  };
}

function parseJsonObject(value, name) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value)); }
  catch { throw new Error(`115 上传 ${name} 格式无效`); }
}

function normalizeCallbackResult(value) {
  if (value == null || value === '') return null;
  if (Buffer.isBuffer(value)) value = value.toString('utf8');
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); }
  catch { return { raw: String(value) }; }
}

export function normalizeItem(item) {
  return {
    id: String(item.fid), parentId: String(item.pid), name: item.fn, isDir: String(item.fc) === '0',
    size: Number(item.fs || 0), sha1: item.sha1 || '', pickCode: item.pc || '', icon: item.ico || '',
    thumbnail: item.thumb || item.v_img || '', modifiedAt: Number(item.upt || 0) * 1000,
    createdAt: Number(item.uppt || 0) * 1000
  };
}

async function hashFile(file, length) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(file, length == null ? {} : { start: 0, end: Math.max(0, length - 1) });
    stream.on('error', reject); stream.on('data', chunk => hash.update(chunk)); stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function hashFileRange(file, start, length) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(file, { start, end: start + length - 1 });
    stream.on('error', reject); stream.on('data', chunk => hash.update(chunk)); stream.on('end', () => resolve(hash.digest('hex')));
  });
}
