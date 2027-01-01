# ModelGate · 自建模型网关

把国内外的**对话 / 图像 / 视频**模型收进一个地址，用一把自己的 Key 对外提供服务：网页控制台点点鼠标就能配，数据全在自己的机器上。

- **零第三方依赖**：后端只用 Node.js 内置模块，没有 `npm install`、没有前端构建链、没有 node_modules。
- **一个地址管所有上游**：DeepSeek、火山方舟（豆包）、阿里百炼（通义千问）、智谱、Kimi、OpenAI、OpenRouter、硅基流动、Anthropic 兼容层、自建中转……只要是 OpenAI 兼容协议就能接。
- **自己的 Key**：签发 `sk-gw-…` 对外，可设 RPM、Token 额度、模型白名单、有效期，随时停用。
- **流式转发**：`/v1/chat/completions` 支持 SSE 直通，边生成边返回；图像、视频、语音、嵌入等接口一起透传。
- **看得见的花费**：每次请求的 token、耗时、状态都进 SQLite；上游余额支持一键查询（DeepSeek / Kimi / 硅基流动 / OpenRouter）或手动记录。
- **主备通道自动切**：同一个模型名可以挂一条主通道和若干备用通道，主通道遇到 429 / 5xx / 超时就自动换下一条，调用方不需要重试。
- **内置调试台**：控制台里直接测流式对话、出图和视频异步任务，不用切终端或 Postman；模型多到几十上百个也能搜着选，常用参数可以存成用例一键填回。
- **任务与产物留档**：图像 / 视频任务的状态、上游任务 id、产物地址都留档，配了对象存储可一键转存。
- **按金额限额**：按模型单价把每次请求换算成成本，对外 Key 除了 token 额度还能设一个金额上限。
- **数据可带走**：控制台一键导出 `.zip`（数据库 + 主密钥），换机器、重装都能原地恢复。
- **三种跑法**：macOS 桌面 App（菜单栏常驻）、Linux/Docker 服务器部署、源码直跑。

> 一句话：**它是一层你自己的 OpenAI 兼容网关，前端是一个不需要构建的控制台。**

**官网：<https://richardliuxc.github.io/modelgate/>** · 不想看字，直接看页面。

---

## 目录

- [界面预览](#界面预览)
- [三种安装方式](#三种安装方式)
- [快速开始](#快速开始)
- [对外接口](#对外接口)
- [配置项](#配置项)
- [数据、备份与升级](#数据备份与升级)
- [安全建议](#安全建议)
- [项目结构](#项目结构)
- [开发与调试](#开发与调试)
- [许可](#许可)

---

## 界面预览

> 截图均为 1600×1000 实拍，数据来自演示实例（`sk-demo-…`、`gw.example.com`、`/tmp/mg-demo`）。

| 概览 | 上游通道（含余额） |
| --- | --- |
| ![概览](docs/screenshots/overview.png) | ![通道](docs/screenshots/providers.png) |

| 模型库 | 对外密钥 |
| --- | --- |
| ![模型](docs/screenshots/models.png) | ![密钥](docs/screenshots/keys.png) |

| 请求日志 | 接入文档（示例随选随生成） |
| --- | --- |
| ![日志](docs/screenshots/logs.png) | ![文档](docs/screenshots/docs.png) |

| 设置（对象存储） | 备份与恢复（含日志保留） |
| --- | --- |
| ![设置](docs/screenshots/settings.png) | ![备份](docs/screenshots/backup.png) |

| 调试台 · 对话（流式） | 调试台 · 文生图 |
| --- | --- |
| ![调试台对话](docs/screenshots/playground-chat.png) | ![调试台文生图](docs/screenshots/playground-image.png) |

| 调试台 · 选模型（可搜索、按通道分组） | 任务记录（状态与产物） | 模型备用通道 |
| --- | --- | --- |
| ![选模型](docs/screenshots/playground-picker.png) | ![任务记录](docs/screenshots/tasks.png) | ![备用通道](docs/screenshots/models-failover.png) |

---

## 三种安装方式

按你的场景挑一个就行，功能完全一样。

### ① macOS 桌面 App（最省事）

下载 `ModelGate-<版本>.dmg`，拖进「应用程序」双击打开。网关会在本机起一个端口，界面用系统 WebView 打开控制台。

- 关掉窗口**不会**停网关，图标常驻菜单栏；点图标可以重开窗口、复制地址、打开数据目录、重启、退出。
- 应用内已经带了 Node 运行时，**不需要你装 Node**。
- dmg 已用 Developer ID 签名并通过 Apple 公证，双击即可打开；断网安装也不受影响。

### ② 服务器部署（Linux / Docker）

**Docker（推荐）**

```bash
docker run -d --name modelgate \
  -p 127.0.0.1:8812:8812 \
  -v "$PWD/modelgate-data:/data" \
  --restart unless-stopped \
  ghcr.io/richardliuxc/modelgate:latest
```

或者用 compose（仓库里 `deploy/docker/docker-compose.yml`）：

```bash
cd deploy/docker && docker compose up -d
```

**预编译包（不用装 Docker、也不用装 Node）**

```bash
# 包名形如 modelgate-<版本>-linux-x64.tar.gz
tar -xzf modelgate-*-linux-x64.tar.gz -C modelgate
cd modelgate && sudo bash install.sh
```

`install.sh` 会建 `modelgate` 系统用户、装成 systemd 服务、数据放 `/var/lib/modelgate`。加 `--dry-run` 可以先看它打算干什么。

然后配反向代理（`deploy/linux/nginx.conf` 是现成模板，注意 SSE 那几行 `proxy_buffering off`），再上 HTTPS。

### ③ 源码直跑（自己改代码 / 想审一遍）

要求 **Node.js 26+**（`node:sqlite` 需要），**不需要** `npm install`：

```bash
git clone git@github.com:richardliuxc/modelgate.git
cd modelgate
node server/index.js           # 打开 http://127.0.0.1:8812
```

要常驻就交给 systemd 或 pm2（仓库里带 `ecosystem.config.cjs`）：

```bash
pm2 start ecosystem.config.cjs && pm2 save
```

> 前端是手写 HTML/CSS/JS，没有构建步骤 —— 改完 `public/` 里的文件刷新页面即可，这也是我们不引 React/Vite 的原因。

---

## 快速开始

1. 打开控制台，第一次会让你**设置管理密码**（存在本机 SQLite，scrypt 哈希）。
2. 「上游通道」→ 添加通道：点一个厂商模板，填 Base URL 和上游 Key（落库前 AES-256-GCM 加密，界面只显示掩码）→ **测试连通** → **拉取模型**。
3. 「模型库」里给模型起对外的名字（别名），填单价（元 / 百万 token），按需停用。拉取时网关会**按模型名自动识别类型**（对话 / 图像 / 视频 / 向量 / 语音 / 重排），认不出来的才跟通道走，导入后随时能改。
4. 「对外密钥」→ 新建 Key，拿到 `sk-gw-…`，可限制 RPM、Token 额度、可用模型、有效期。
5. 把地址和 Key 交给业务方：

```bash
curl http://127.0.0.1:8812/v1/chat/completions \
  -H "Authorization: Bearer sk-gw-xxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4-pro","messages":[{"role":"user","content":"你好"}]}'
```

「接入文档」页面会按你选的 Key 与模型**自动生成** curl / Python / Node 示例，直接复制可用。

---

## 对外接口

| 接口 | 说明 |
| --- | --- |
| `GET /v1/models` | 当前 Key 可用的模型别名 |
| `POST /v1/chat/completions` | 对话，支持 `stream: true`（SSE） |
| `POST /v1/images/generations` | 文生图，配合 OSS 可自动转存 |
| `POST /v1/embeddings` | 向量 |
| `POST /v1/responses` | Responses 风格接口透传 |
| `POST /v1/audio/speech` | 语音合成透传 |
| `ANY /v1/:a(/:b)(/:c)` | 其余路径通用透传（视频任务、轮询等） |

鉴权：`Authorization: Bearer sk-gw-…`，也接受 `x-api-key`。请求校验顺序：Key 有效性 → 停用/过期 → RPM → 模型白名单 → 额度 → 选通道 → 转发 → 记账。

支持跨域（`/v1/*` 带 CORS），浏览器里直连也能用。

## 配置项

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8812` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址。**默认只听本机**，要对外必须显式改成 `0.0.0.0` |
| `GATEWAY_DATA_DIR` | 仓库下 `data/` | 数据根目录，服务会自己拼 `/data` |
| `GATEWAY_SECRET` | 空 | 主密钥（hex），设了就不读 `data/.secret`，适合容器里放 secret |
| `NODE_ENV` | — | `production` 关闭部分调试输出 |

## 数据、备份与升级

- 数据目录（按平台）：
  - macOS App：`~/Library/Application Support/ModelGate`
  - Linux 预编译包：`/var/lib/modelgate`
  - Docker：容器内 `/data`（映射到宿主机卷）
  - Windows：`%APPDATA%\ModelGate`
- 关键文件：`data/gateway.db`（SQLite，WAL）、`data/.secret`（主密钥，**丢了它已存的上游 Key 全部解不开**）。
- **备份**：控制台「设置 → 备份与恢复 → 导出备份」，得到含 `gateway.db` + `.secret` 的 zip；导入同一个 zip 后点「重启网关」生效，旧数据会保留一份副本。
- **升级**：数据库带版本号（`PRAGMA user_version`），启动时会自动跑迁移，不必手动改表；升级前建议先导一份备份。
- **日志保留**：默认保留 30 天 / 最多 10 万条，超出自动清理，可在设置里改。

## 安全建议

1. **别把管理端暴露到公网**：默认只监听 `127.0.0.1`；要对外用 Nginx 反代，只放行 `/v1/*`，`/admin/*` 加 IP 白名单（模板已写好）。
2. 全站 HTTPS，SSE 记得关缓冲。
3. 首次登录立刻改掉初始密码，用 12 位以上。
4. `data/` 目录权限 700，`.secret` 600；备份文件同样敏感，别放公共网盘。
5. 每个业务方一把 Key，配上 RPM 与额度；出问题直接停用那一把。

发现安全问题请按 [SECURITY.md](SECURITY.md) 私下联系，不要开公开 issue。

## 项目结构

```
server/            后端（零第三方依赖）
  index.js         入口：路由、静态文件、启动自检
  config.js        环境变量、数据目录、主密钥、备份导入落地
  db.js            SQLite 与版本化迁移
  admin.js         管理 API（通道 / 模型 / Key / 日志 / 设置 / 备份 / 余额）
  gateway.js       对外 /v1 转发、流式、记账
  balance.js       各厂商余额查询适配
  backup.js        zip 备份导出与导入
  zip.js           极简 zip 读写（不引依赖）
  crypto.js        AES-256-GCM、scrypt、会话签名、Key 生成
  oss.js           阿里云 OSS 签名与转存
public/            控制台（手写 HTML/CSS/JS，无构建）
desktop/           macOS 桌面端（Tauri 2 + 内置 Node 运行时）
deploy/            Docker / Linux / Windows 打包与部署脚本
```

## 开发与调试

```bash
PORT=8812 GATEWAY_DATA_DIR=/tmp/modelgate-dev node server/index.js
```

- `GATEWAY_DATA_DIR` 是**根目录**，服务自己拼 `/data`。
- 桌面端：`./deploy/build-macos.sh --node "$(command -v node)" --no-install` 出 dmg；需要 Rust 工具链。
- 出各平台预编译包：`./deploy/build-release.sh all`（会下载并校验官方 Node 运行时）。
- 图标：`swift desktop/tools/make-icons.swift app /tmp/icon.png`（应用图标）、`... tray /tmp/tray.png`（菜单栏模板图标）。

## 许可

[MIT](LICENSE)。随便用：自用、改、二次分发、集成进自己的商业产品、打包卖都行，只要保留版权声明和许可声明。没有附加条件，也不需要联系作者。

---

**不收集任何遥测**。这个网关运行的每一个字节都在你自己的机器上。

---

**搜这些词都能找到这个项目**：自建模型网关 / LLM Gateway / OpenAI 兼容代理 / OpenAI-compatible proxy / API 网关 / 多模型统一接口 / 上游 Key 托管 / `sk-` 密钥分发 / DeepSeek 中转 / 硅基流动 / 火山方舟 / 通义千问 / Kimi / OpenRouter / 图像与视频模型 / 异步任务 / 成本统计 / SQLite / Tauri / 自托管 / self-hosted / AI gateway / model router。
