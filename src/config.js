import fs from 'node:fs';
import path from 'node:path';
import { LocalTokenStore, WebDavTokenStore, validateTokens } from './token-store.js';
import { configureTokenWebDav } from './token-webdav.js';
import { configureWebDav } from './webdav.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class ConfigStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    let config;
    try { config = JSON.parse(fs.readFileSync(this.filePath, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error('找不到 config.json，请复制 config.example.json 并填写配置');
      if (error instanceof SyntaxError) throw new Error('config.json 不是有效的 JSON');
      throw error;
    }
    if (!isObject(config)) throw new Error('config.json 必须是 JSON 对象');
    for (const key of ['server', 'auth', '115', 'upload', 'downloads', 'tokenWebdav', 'webdav']) {
      config[key] ??= {};
      if (!isObject(config[key])) throw new Error(`${key} 配置必须是 JSON 对象`);
    }
    const api = config['115'];
    api.tokenMode ??= 'webdav';
    if (!['local', 'webdav'].includes(api.tokenMode)) {
      throw new Error('115.tokenMode 必须是 local 或 webdav');
    }
    if ('tokensFile' in api) throw new Error('不支持 115.tokensFile，本地模式请在 115 中填写 accessToken 和 refreshToken');
    configureTokenWebDav(config.tokenWebdav, api.tokenMode);
    configureWebDav(config.webdav);
    if (config.tokenWebdav.enabled && config.webdav.enabled) {
      const paths = [config.tokenWebdav.path.toLowerCase(), config.webdav.path.toLowerCase()];
      if (paths[0] === paths[1] || paths[0].startsWith(`${paths[1]}/`) || paths[1].startsWith(`${paths[0]}/`)) throw new Error('tokenWebdav.path 与 webdav.path 不能重叠');
    }
    if (api.tokenMode === 'local') {
      validateTokens(api);
      this.tokenStore = new LocalTokenStore(this.filePath);
    } else {
      this.tokenStore = new WebDavTokenStore(api.tokensWebdav || {});
    }
    api.rootId = String(api.rootId ?? '0');
    api.pageSize = integer(api.pageSize, 200, 1, 1150, '115.pageSize');
    api.requestIntervalMs = integer(api.requestIntervalMs, 1000, 0, 60000, '115.requestIntervalMs');
    api.orderBy ||= 'file_name';
    api.orderDirection ||= 'asc';
    if (!['asc', 'desc'].includes(api.orderDirection)) throw new Error('115.orderDirection 必须是 asc 或 desc');

    config.server.host ||= '0.0.0.0';
    config.server.port = integer(config.server.port, 2001, 1, 65535, 'server.port');
    config.server.siteTitle ||= '115 Manager';
    if (config.server.publicUrl) {
      let url;
      try { url = new URL(config.server.publicUrl); } catch { throw new Error('server.publicUrl 必须是 HTTP/HTTPS 地址'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('server.publicUrl 必须是不带账号、查询参数和片段的 HTTP/HTTPS 地址');
      }
    }
    config.auth.enabled ??= true;
    if (config.auth.enabled && (typeof config.auth.password !== 'string' || !config.auth.password.trim())) {
      throw new Error('请配置管理端登录密码 auth.password');
    }
    config.upload.tempDir ||= './data/uploads';
    const downloads = config.downloads;
    downloads.enabled ??= true;
    downloads.directory ||= './data/downloads';
    downloads.aria2Path ||= 'aria2c';
    downloads.rpcPort = integer(downloads.rpcPort, 6801, 1, 65535, 'downloads.rpcPort');
    downloads.rpcSecret ||= '115-manager-local';
    downloads.maxConcurrent = integer(downloads.maxConcurrent, 3, 1, 100, 'downloads.maxConcurrent');
    downloads.connectionsPerServer = integer(downloads.connectionsPerServer, 8, 1, 16, 'downloads.connectionsPerServer');
    downloads.maxRetries = integer(downloads.maxRetries, 5, 0, 100, 'downloads.maxRetries');
    downloads.retryDelayMs = integer(downloads.retryDelayMs, 5000, 1000, 60000, 'downloads.retryDelayMs');
    downloads.removeAfterUpload ??= true;
    this.value = config;
  }

  resolvePath(value) { return path.resolve(path.dirname(this.filePath), value); }
}

function integer(value, fallback, min, max, name) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数`);
  return number;
}
