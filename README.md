# 115 Manager

轻量的 115 网盘 Web 文件管理器，支持文件管理、媒体预览、固定直链，以及通过 aria2 下载后自动上传到 115。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

基于 Node.js 和 Express，前端无需构建，也无需数据库。115 令牌支持**本地配置**和**远程 WebDAV**两种存储方式，可在配置文件中切换，令牌失效后自动刷新并写回所选存储。另提供两个可选的 WebDAV 入口：115 文件访问和本地令牌共享，分别使用独立账号密码。

## 功能

| 功能 | 说明 |
| --- | --- |
| 文件浏览 | 浏览目录、按名称筛选当前目录、下载文件、预览浏览器支持的媒体格式 |
| 文件操作 | 新建目录、重命名、移动、复制、删除文件或目录 |
| 文件上传 | 浏览器选择或拖拽上传，支持秒传、二次验证和 OSS 上传 |
| 固定直链 | 复制 `/d/目录/文件名` 地址，每次访问获取新的 115 临时下载地址并返回 `302` |
| 离线下载 | 批量 HTTP/HTTPS 链接、进度显示、取消、自动重连、失败重试和断点续传，完成后上传到所选 115 目录 |
| 文件 WebDAV | 外部应用浏览和下载 115 内容，可选开启上传及文件管理 |
| 令牌 WebDAV | 本地模式下共享根目录仅含 `tokens.json` 的 WebDAV，支持读取、回写与独占锁 |
| 管理端登录 | 自定义密码登录 |
| 令牌管理 | 本地／WebDAV 模式切换，自动刷新 access token 和 refresh token，写回时保留其他配置字段 |

## 快速开始

### 1. 准备环境与令牌

- **Node.js 20 或更新版本**，以及 npm。
- **115 Open 令牌**：可前往 [api.oplist.org](https://api.oplist.org/) 获取 `access_token` 和 `refresh_token`。
- **aria2c（可选）**：使用离线下载功能时需要安装，并为临时下载及上传预留磁盘空间。
- **远程 WebDAV 服务（可选）**：仅在 WebDAV 令牌模式下需要，须支持读取和通过 `PUT` 覆盖写入 `tokens.json`。

安装 aria2：

```bash
# macOS
brew install aria2

# Debian / Ubuntu
sudo apt update
sudo apt install aria2
```

### 2. 克隆并安装

```bash
git clone https://github.com/taotao2010/115-manager.git
cd 115-manager
npm ci
cp config.example.json config.json
```

如果已有 `config.json`，保留现有配置，无需再次复制示例。

### 3. 选择令牌存储方式

编辑 `config.json`，先设置 `auth.password` 为你的管理端登录密码，再选择以下任意一种令牌模式。下列 JSON 是配置片段，对应示例文件中的字段；完整配置见 [config.example.json](./config.example.json)。

#### 方式一：本地配置

适合单实例部署，无需 WebDAV。在配置文件中直接填写令牌：

```json
{
  "auth": {
    "enabled": true,
    "password": "替换为你的管理端登录密码"
  },
  "115": {
    "tokenMode": "local",
    "accessToken": "你的 access_token",
    "refreshToken": "你的 refresh_token",
    "rootId": "0"
  }
}
```

此模式只读取本地配置中的令牌，忽略 `tokensWebdav`。刷新成功后，新令牌自动写回当前配置文件（包括通过 `CONFIG_PATH` 指定的文件），保留其他配置字段。进程需要该文件及其所在目录的读写权限，写回采用同目录临时文件和原子替换；在支持 Unix 权限的平台上，新文件权限为 `0600`。

本地模式按**单进程**使用设计，不要让多个服务进程同时刷新同一份本地配置。需要给其他设备共享令牌时，可开启下文的令牌 WebDAV 入口，其他设备通过 WebDAV 模式连接。

#### 方式二：远程 WebDAV

在 WebDAV 服务上准备 `tokens.json`，使用以下结构填写已有令牌：

```json
{
  "115open": {
    "accessToken": "你的 access_token",
    "refreshToken": "你的 refresh_token"
  }
}
```

然后填写本地配置：

```json
{
  "auth": {
    "enabled": true,
    "password": "替换为你的管理端登录密码"
  },
  "115": {
    "tokenMode": "webdav",
    "tokensWebdav": {
      "url": "https://webdav.example.com/你的目录/tokens.json",
      "username": "你的 WebDAV 账号",
      "password": "你的 WebDAV 密码",
      "lockMode": "auto"
    },
    "rootId": "0"
  }
}
```

`url` 必须是 **`tokens.json` 的完整 HTTP/HTTPS 文件地址**，包含 WebDAV 挂载路径。账号密码单独填写；匿名服务须将 `username` 和 `password` 同时留空。远程文件不能超过 64 KiB，可包含其他网盘配置；刷新只更新 `115open` 中的两个令牌字段。

此模式忽略本地 `accessToken` 和 `refreshToken`，新令牌只写回远程文件，WebDAV 不可用时直接报错。远程模式需关闭本机的 `tokenWebdav.enabled`。未配置 `tokenMode` 时默认使用 `webdav`，兼容旧版配置。

两种模式的字段名均使用 `accessToken` 和 `refreshToken`，两者必须同时存在且非空。修改 `tokenMode` 后需重启服务；当前模式下外部修改的令牌会在后续请求中重新读取。模式之间不会自动复制令牌，请先在目标存储中填入当前有效的令牌。

### 4. 启动服务

```bash
npm start
```

浏览器访问 [http://localhost:2001/](http://localhost:2001/)；远程部署时将 `localhost` 替换为服务器地址，使用 `auth.password` 登录。

真实配置、令牌、临时文件和日志已列入 [.gitignore](./.gitignore)，请勿将真实凭据写入示例或提交到仓库。若自行指定其他配置文件名，请将其加入忽略规则。

## 部署

### 指定配置文件

```bash
CONFIG_PATH=/绝对路径/config.json npm start
```

默认读取项目根目录下的 `config.json`。上传和下载临时目录相对于**配置文件所在目录**解析。

### 使用 PM2

项目提供 [ecosystem.config.cjs](./ecosystem.config.cjs)，按单实例运行：

```bash
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
```

如需开机自动启动，运行 `pm2 startup` 并执行其输出的系统配置命令。使用提供的 PM2 配置时，日志写入 `logs/`。

### 域名与反向代理

使用域名部署时，将 `server.publicUrl` 设置为外部访问地址，例如 `https://files.example.com`，生成的直链会使用该地址。反向代理需要保留请求路径；通过代理访问时，按实际可信代理设置 `server.trustProxy`。

对外部署建议使用 HTTPS，并保持管理端密码登录开启。

## 对外提供 WebDAV

两个入口与管理端共用 `server.port`，默认均关闭，使用独立的 HTTP Basic Auth 账号密码。反向代理部署时保留路径并使用 HTTPS；客户端的 WebDAV 地址填写对应的入口目录。

| 入口 | 默认目录地址 | 用途 | 适用令牌模式 |
| --- | --- | --- | --- |
| 115 文件 WebDAV | `http://服务器地址:2001/dav/` | 访问 `115.rootId` 下的网盘内容 | 本地或远程 |
| 令牌 WebDAV | `http://服务器地址:2001/tokens/` | 根目录只包含 `tokens.json` | 仅本地 |

### 115 文件 WebDAV

在 `config.json` 中添加或修改：

```json
{
  "webdav": {
    "enabled": true,
    "path": "/dav",
    "username": "files",
    "password": "替换为你的文件 WebDAV 密码",
    "readOnly": true
  }
}
```

重启后，外部应用使用 `http://服务器地址:2001/dav/` 和上述账号密码连接。网盘根目录由 `115.rootId` 决定，与 Web 管理端一致。

- 默认只读，支持 `OPTIONS`、`PROPFIND`（Depth `0` / `1`）、`GET` 和 `HEAD`。
- `GET` 实时获取 115 下载地址并返回 `302`，客户端需支持跳转；`HEAD` 返回文件大小等元信息。
- 将 `readOnly` 改为 `false` 后，支持上传新文件（`PUT`）、新建目录（`MKCOL`）、删除（`DELETE`）、移动／重命名（`MOVE`）和复制（`COPY`）。上传经过服务器临时目录，完成或失败后清理临时文件。
- 已存在的文件或复制／移动目标不会被覆盖；冲突返回 `412`。复制到同目录下的不同名称、目标目录存在同名中间文件等受 115 API 限制的操作会返回冲突。
- 文件入口提供 WebDAV **class 1**，不支持无限深度递归列表、`LOCK`、`UNLOCK` 或 `PROPPATCH`。依赖这些功能的客户端可能无法完成全部操作。

### 本地令牌 WebDAV

保持 `115.tokenMode` 为 `local` 并填入有效令牌，然后配置：

```json
{
  "tokenWebdav": {
    "enabled": true,
    "path": "/tokens",
    "username": "tokens",
    "password": "替换为你的令牌 WebDAV 密码"
  }
}
```

重启后：

- WebDAV 根目录：`http://服务器地址:2001/tokens/`。
- 令牌文件完整地址：`http://服务器地址:2001/tokens/tokens.json`。
- 根目录仅列出 `tokens.json`，内容为 `{ "115open": { "accessToken": "…", "refreshToken": "…" } }`；管理端密码、WebDAV 密码及其他本地配置不会被暴露。

`tokens.json` 是当前本地令牌的实时视图，无需额外创建文件。外部 `PUT` 成功后，两个令牌字段写回本地配置；只同步这两个字段，上传 JSON 中的其他字段不会写入本地配置。

支持 `OPTIONS`、`PROPFIND`、`GET`、`HEAD`、`PUT`、`LOCK` 和 `UNLOCK`，写入须使用合法 JSON，包含非空的一对令牌，最大 64 KiB。文件名固定，不支持临时文件重命名、删除或创建其他文件。

`GET` / `HEAD` 提供强 `ETag`，`PUT` 支持 `If-Match`。外部独占锁与本机自动刷新使用同一进程内的锁；持锁写入须带 WebDAV `If` 头。锁默认 120 秒，可续期，服务重启后锁失效。外部应用自行刷新令牌时应遵循 `LOCK → 重新读取 → 刷新 → PUT → UNLOCK`，避免多个应用同时使用会轮换的旧 refresh token。

其他运行本项目的设备可选择远程模式，填写：

```json
{
  "115": {
    "tokenMode": "webdav",
    "tokensWebdav": {
      "url": "https://你的服务域名/tokens/tokens.json",
      "username": "tokens",
      "password": "与共享服务一致的令牌 WebDAV 密码",
      "lockMode": "required"
    }
  },
  "tokenWebdav": {
    "enabled": false
  }
}
```

`webdav.path` 和 `tokenWebdav.path` 可自定义，两个目录不能相同或互相嵌套，也不能占用管理 API、前端资源或固定直链路径。

## 使用说明

### 固定直链

文件操作菜单中的“复制直链”会弹出并选中 URL，可点击复制按钮或手动复制，HTTP 环境也可使用。

```text
https://files.example.com/d/目录/文件名.mp4
              ↓ 每次访问重新获取下载地址
115 临时下载地址（302 跳转）
```

**直链无需登录，持有链接即可访问文件。** 固定的是本站路径；115 临时 URL 过期不影响本站链接，文件重命名、移动或删除后旧路径会失效。

### 离线下载

在页面中填写 HTTP/HTTPS 下载链接，每行一条，一次最多 100 条，并选择上传目标目录。数据流为：

```text
下载源 → 服务器本地磁盘（aria2）→ 所选 115 目录
```

- 下载中断且已获取文件大小时，默认最多自动重连 5 次，等待 5、10、20、40、60 秒；断点续传需要源站支持。
- 失败后可手动重试。下载失败时继续使用已有进度；上传失败时重试上传。
- 上传成功后默认删除本地下载文件，可通过 `downloads.removeAfterUpload` 调整。
- **任务列表保存在内存中，重启后不会恢复。**

没有安装 aria2 时，文件管理和直链服务仍可使用；添加下载任务会提示“下载引擎尚未就绪”。如果不使用离线下载，可设置 `downloads.enabled` 为 `false`。

## 配置参考

以下默认值与示例配置一致：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `server.host` / `server.port` | `0.0.0.0` / `2001` | 监听地址和端口 |
| `server.siteTitle` | `115 Manager` | 页面标题 |
| `server.publicUrl` | 空 | 生成直链使用的外部地址；未填时使用当前请求地址 |
| `server.trustProxy` | `false` | Express 可信代理设置，按实际部署配置 |
| `auth.enabled` / `auth.password` | `true` / 空 | 管理端登录；开启时必须设置非空密码 |
| `115.tokenMode` | `webdav` | `local`：本地配置；`webdav`：远程令牌文件 |
| `115.accessToken` / `refreshToken` | 空 | 本地模式必填，刷新后自动更新 |
| `115.tokensWebdav.url` | 示例地址，需修改 | WebDAV 模式必填，远程 `tokens.json` 的完整地址 |
| `115.tokensWebdav.username` / `password` | 空 | WebDAV 账号密码，必须同时填写或同时留空 |
| `115.tokensWebdav.lockMode` | `auto` | WebDAV 刷新锁模式：`auto`、`required`、`off` |
| `115.rootId` | `"0"` | 挂载根目录 ID |
| `115.pageSize` | `200` | API 分页大小，最大 `1150` |
| `115.requestIntervalMs` | `1000` | 115 API 请求最小间隔，单位毫秒 |
| `115.orderBy` / `orderDirection` | `file_name` / `asc` | 文件排序字段及方向，方向为 `asc` 或 `desc` |
| `webdav.enabled` / `readOnly` | `false` / `true` | 开启 115 文件 WebDAV；是否只读 |
| `webdav.path` | `/dav` | 文件 WebDAV 挂载目录 |
| `webdav.username` / `password` | `115` / 空 | 文件 WebDAV 独立账号密码，开启时必须非空 |
| `tokenWebdav.enabled` | `false` | 仅本地模式可开启令牌 WebDAV |
| `tokenWebdav.path` | `/tokens` | 令牌 WebDAV 挂载目录 |
| `tokenWebdav.username` / `password` | `tokens` / 空 | 令牌 WebDAV 独立账号密码，开启时必须非空 |
| `upload.tempDir` | `./data/uploads` | 浏览器上传的临时目录 |
| `downloads.enabled` | `true` | 是否启用离线下载引擎 |
| `downloads.directory` | `./data/downloads` | 离线下载的临时目录 |
| `downloads.aria2Path` | `aria2c` | aria2 可执行文件名称或路径 |
| `downloads.rpcPort` / `rpcSecret` | `6801` / `115-manager-local` | 本机 aria2 RPC 端口和密码；连接现有 aria2 时需与其一致 |
| `downloads.maxConcurrent` | `3` | 最大并行下载任务数 |
| `downloads.connectionsPerServer` | `8` | 每个下载任务的连接数，最大 `16` |
| `downloads.maxRetries` | `5` | 自动重连次数，`0` 禁用自动重连 |
| `downloads.retryDelayMs` | `5000` | 初始重连等待时间，范围 `1000–60000` 毫秒 |
| `downloads.removeAfterUpload` | `true` | 上传成功后删除本地下载文件 |

不支持旧版 `115.tokensFile` 配置，本地模式请直接填写配置文件中的令牌字段。

## 令牌刷新与多设备共享

每次 115 请求前读取所选存储的令牌，外部更新会在后续请求中生效。115 返回令牌失效错误（包括 HTTP `401`）时，同一进程的并发请求共用一次刷新，新令牌同步成功后才用于重试请求。

WebDAV 模式提供以下锁选项：

| 锁模式 | 行为 | 适用场景 |
| --- | --- | --- |
| `auto` | 尝试 WebDAV 独占锁；仅在服务明确返回 `405` 或 `501` 时降级为无锁模式 | 默认模式 |
| `required` | 必须获取 WebDAV 锁，否则报错 | 多设备共享会轮换的刷新令牌 |
| `off` | 不发送锁请求 | 只有一个进程使用令牌的环境 |

多设备共用令牌时，应选择支持 WebDAV 锁的服务并使用 `required`，其他刷新程序也需遵循相同的锁流程。无锁模式只能串行处理本进程的刷新，无法阻止多台设备同时刷新。

<details>
<summary>刷新流程、版本保护与回写失败处理</summary>

WebDAV 支持锁时，流程为 `LOCK → 重新读取 → 刷新 → PUT → UNLOCK`。拿锁后若发现其他设备已更新令牌，则直接使用远程的新令牌。

写回保留其他配置字段。WebDAV 服务提供强 `ETag` 时，`PUT` 携带 `If-Match`；持锁时同时携带 WebDAV `If` 头。没有强 `ETag` 且未持锁时，无法原子防止并发覆盖。

WebDAV 回写遇到临时错误最多尝试 3 次。本地或远程回写仍失败时报告错误，并仅在内存保留新令牌；后续请求先重试同步，避免再次使用旧 refresh token。**同步失败期间请保留进程运行**，修复写入问题后再发起请求；重启会丢失内存中的待同步令牌。

</details>

## 常见问题

**启动提示找不到配置或未设置密码？** 复制 `config.example.json` 为 `config.json`，填写 `auth.password`，并完成所选令牌模式的配置。配置文件必须是有效 JSON。

**本地模式刷新后无法保存？** 检查配置文件及所在目录是否可写，磁盘是否有可用空间。修复后保留当前进程并再次请求，以同步内存中的新令牌。

**读取 WebDAV 的 `tokens.json` 失败？** 检查 URL 是否包含完整挂载路径及文件名、服务是否可达、账号是否有读取和覆盖写入权限。`401` / `403` 通常需要检查凭据或权限，`404` 需要检查文件路径。

**提示获取 WebDAV 令牌锁失败？** 检查服务是否支持 `LOCK` / `UNLOCK`。单进程环境可按服务能力选择 `auto` 或 `off`；多设备共享时应使用支持锁的服务。

**115 刷新令牌也已失效？** 前往 [api.oplist.org](https://api.oplist.org/) 重新获取令牌，将新的一对令牌更新到当前模式对应的配置或远程文件。

**媒体无法预览？** 预览取决于浏览器对媒体容器和编码的支持；本项目不提供转码功能。

## 开发与贡献

```bash
npm ci
npm run dev    # 监听服务端文件变化并重启，需要先完成配置
npm run check  # 语法检查与全部自动测试
```

测试使用模拟令牌和本地模拟服务，不会调用真实 115 或远程 WebDAV，也无需填写真实凭据。覆盖文件管理、上传、固定直链、下载重连、上传重试，两种令牌模式的并发刷新、持久化、回写恢复和版本冲突，以及两个 WebDAV 入口的认证、目录隔离、读写、锁协调与文件操作。

```text
src/                   服务端、115 API、令牌存储与下载管理
public/                Web 页面、样式与浏览器脚本
test/                  自动测试及模拟 WebDAV 服务
config.example.json    不含真实凭据的配置示例
ecosystem.config.cjs   PM2 单实例配置
```

欢迎提交 [Issue](https://github.com/taotao2010/115-manager/issues) 或 [Pull Request](https://github.com/taotao2010/115-manager/pulls)。提交问题时请提供 Node.js 版本、复现步骤及已脱敏的错误日志；提交代码前运行 `npm run check`，并为行为变更补充必要测试。

## 来源与开源协议

本项目由 `115manager` 移植并整理，提供 Web 文件管理、文件与令牌 WebDAV、固定直链、aria2 离线下载和可切换的令牌存储。

采用 [MIT License](./LICENSE)。允许使用、修改、分发和商业使用，需保留版权及许可声明；软件按“原样”提供，不附带担保。第三方依赖遵循各自的许可证。
