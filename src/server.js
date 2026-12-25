import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from './config.js';
import { TokenManager } from './auth.js';
import { Open115Client } from './client.js';
import { DownloadManager } from './download-manager.js';
import { createApp } from './app.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function start() {
  const store = new ConfigStore(process.env.CONFIG_PATH || path.join(root, 'config.json'));
  const cfg = store.value;
  cfg.upload.tempDir = store.resolvePath(cfg.upload.tempDir);
  cfg.downloads.directory = store.resolvePath(cfg.downloads.directory);
  const tokens = new TokenManager(store);
  const client = new Open115Client(store, tokens);
  const downloads = new DownloadManager(cfg.downloads, client);
  const app = createApp({ cfg, tokens, client, downloads });
  const server = app.listen(cfg.server.port, cfg.server.host, () => {
    console.log(`115 Manager: http://${cfg.server.host}:${cfg.server.port}`);
    console.log(`115 令牌存储: ${store.tokenStore.label}`);
    if (app.locals.tokenWebdav) console.log(`令牌 WebDAV: ${cfg.server.publicUrl || `http://${cfg.server.host}:${cfg.server.port}`}${app.locals.tokenWebdav.mountPath}/`);
    if (app.locals.webdav) console.log(`115 文件 WebDAV: ${cfg.server.publicUrl || `http://${cfg.server.host}:${cfg.server.port}`}${app.locals.webdav.mountPath}/`);
    if (cfg.downloads.enabled) {
      downloads.init().then(() => console.log('[downloads] aria2 ready'))
        .catch(error => console.error('[downloads] disabled:', error.message));
    }
  });
  server.on('error', async error => {
    console.error('115 Manager 启动失败:', error.message);
    await downloads.close();
    await app.locals.tokenWebdav?.close();
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      setTimeout(() => process.exit(1), 5000).unref();
      await downloads.close();
      await app.locals.tokenWebdav?.close();
      await new Promise(resolve => server.close(resolve));
      process.exit(0);
    });
  }
}

start().catch(error => {
  console.error('115 Manager 启动失败:', error.message);
  process.exitCode = 1;
});
