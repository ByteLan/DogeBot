# DogeBot

DogeBot 包含 Node.js 服务端、Electron 桌面客户端和可独立使用的 TikTok 浏览器扩展。服务端负责用户登录、SQLite 数据持久化、飞书机器人绑定，以及为每个已绑定机器人维护独立的飞书长连接。桌面客户端提供机器人管理、群聊、抖音监控和设备设置工作区。浏览器扩展将个人 TikTok 收藏和点赞中的新增视频链接发送到指定飞书或 Lark 群。

服务端安装、构建和运行需要 Node.js `24` 及以上版本，与当前 `@syru/byted-sticker-generator` 的运行要求保持一致。

## 文档导航

- [产品规格](product-spec/README.md)：按功能模块介绍当前能力、交互、默认值和边界。
- [开发协作规范](AGENTS.md)：组件、构建、文档维护和验证约定；普通文件 `CLAUDE.md` 通过 `@AGENTS.md` 导入，供 Windows、Linux 和 macOS 共用。
- [方案与调研](docs/)：按日期保存设计取舍与实施记录。
- [server 文档](apps/server/README.md) / [desktop 文档](apps/desktop/README.md)：安装、部署、接口和打包。
- [TikTok 扩展使用说明](apps/tiktok-extension/README.md)介绍浏览器安装、列表监听、群推送和独立回归测试。

## 项目结构

```text
DogeBot/
├── apps/
│   ├── server/    # Node.js 服务端，独立 pnpm 项目
│   ├── desktop/   # Electron 桌面客户端，独立 pnpm 项目
│   └── tiktok-extension/  # Chrome / Edge 浏览器扩展
├── common/        # 保留的 Rush 配置
├── package.json
└── rush.json
```

## 应用说明

- `apps/server`：服务端应用，提供 REST API、SQLite 存储、多用户登录、飞书 bot 手动绑定、扫码创建绑定、飞书 WebSocket 长连接、机器人命令处理。
- `apps/desktop`：桌面客户端，提供服务端 URL、用户名、密码登录入口，并支持手动绑定、扫码创建绑定、探测、删除当前用户绑定的飞书 bot。
- `apps/tiktok-extension` 在浏览器本地记录已见视频，支持手动预览、后台检查、单群 Webhook 和[应用机器人多群推送](apps/tiktok-extension/README.md#应用机器人与多群接入)。

## 快速开始

仅使用 TikTok 同步时，在 `chrome://extensions/` 开启并保持开发者模式，点击「加载已解压的扩展程序」，选择 `apps/tiktok-extension/extension`。无需启动 DogeBot 桌面端或服务端。

- **收藏和点赞自动推送**　使用 macOS、Chrome 和飞书应用机器人，按[中文安装与登录态接口指南](apps/tiktok-extension/README.md#用登录态定时推送收藏和点赞)安装本机助手。在自己的个人主页打开拾集，点「准备收藏和点赞接口」，依次打开「收藏」「已赞」，再点「开启双列表接口推送」。可勾选「关闭主页后自动接续」。首次只记录，此后每分钟检查两个列表，同一作品只推一次。授权按账号和机器人记住，首页可一键「关闭监听」。
- **单群 Webhook**　可用[网页模式](apps/tiktok-extension/README.md#接通群推送)分别检查收藏和点赞。链接或标题卡片无需安装本机助手，封面卡片另需[配置图片上传](apps/tiktok-extension/README.md#在-macos-上启用封面卡片)。

安装、构建和运行服务端使用 Node.js `24` 及以上版本。虽然当前 `package.json` 的 engines 仍允许部分 `22.x` / `23.x`，贴纸生成依赖要求 Node.js `>=24.0.0`。

安装并启动服务端：

```bash
cd /Users/bytedance/flux2/DogeBot/apps/server
pnpm install
pnpm add-user admin 'change-me'
pnpm dev
```

安装并启动桌面客户端：

```bash
cd /Users/bytedance/flux2/DogeBot/apps/desktop
pnpm install
pnpm dev
```

各应用独立维护依赖，请在对应应用目录内安装依赖和运行脚本。日常不要在根目录执行 `pnpm install`。浏览器扩展的开发依赖只用于测试，需在 `apps/tiktok-extension` 中单独运行 `pnpm test`。

回归测试统一使用 Vitest。安装好两个应用的开发依赖后，在仓库根目录运行 `pnpm test` 可依次完成 server 与 desktop 的测试及相关类型检查；也可在各应用目录单独运行 `pnpm test`。聊天 API 使用临时数据库和模拟飞书，桌面交互使用模拟 DOM，不访问真实飞书租户。修复范围见[聊天审查修复记录](docs/2026-10-17/chat-review-fixes-and-vitest.md)。

如果需要临时使用保留的 Rush 配置，可以在根目录执行 `pnpm rush:update` 或 `pnpm rush:build`。

## 服务端能力

默认服务地址是 `http://127.0.0.1:3000`。

主要能力：

- 多用户登录：使用本地用户名和密码登录，登录后通过 Bearer token 调用 API。
- 用户隔离：每个用户只能看到和管理自己绑定的飞书 bot。
- 多 bot 绑定：每个用户可以绑定多个飞书 bot。
- 扫码创建绑定：复用 Hermes 的飞书注册流程，支持通过扫码创建新飞书机器人并自动绑定到当前用户。
- 独立长连接：服务端为每个启用的 bot 创建独立飞书 WebSocket 长连接，并在服务启动时自动恢复。
- SQLite 持久化：用户、bot 绑定、机器人命令相关数据都存储在本地 SQLite 数据库中。
- Webhook 兜底：保留 `/feishu/webhook/:botId` 作为飞书事件回调的备用调试入口。

环境变量：

- `PORT`：服务端 HTTP 端口，默认 `3000`。
- `DOGEBOT_DATA_DIR`：SQLite 数据目录，默认 `apps/server/data`。
- `DOGEBOT_AUTH_SECRET`：登录 token 签名密钥；开发环境有默认值，生产环境建议显式配置。

抖音检测频控（可选，均有默认值）：

- `DOGEBOT_DOUYIN_CHECK_CONCURRENCY`：抖音有效性检测的全局并发数，整数，默认 `1`（串行）。
- `DOGEBOT_DOUYIN_CHECK_QPS`：每秒最多放行的检测数，支持小数（如 `0.5` 表示每 2 秒一个），默认 `1`。
- `DOGEBOT_DOUYIN_CHECK_QUEUE_MAX`：检测队列上限，整数，默认 `0`（不限）；超限的请求降级为“探测失败”，不做破坏性处理。
- `DOGEBOT_DOUYIN_CHECK_CACHE_HOURS`：数据库标题缓存的新鲜期，单位小时，支持小数，默认 `24`；命中缓存直接返回，不发起网络请求。
- `DOGEBOT_DOUYIN_OPEN_API_CACHE_SECONDS`：两个 OpenAPI 接口（`/mm` 与 `/mm/redirect`）共用的短缓存，单位秒，支持小数，默认 `2`。
- `DOGEBOT_DOUYIN_CHECK_STAGE1_ENABLED`：是否启用检测阶段1（移动端分享页，靠标题判定），默认 `true`。
- `DOGEBOT_DOUYIN_CHECK_STAGE2_ENABLED`：是否启用检测阶段2（Web 详情 API 二次确认，可拿到真实标题），默认 `true`；关闭后阶段1 的兜底标题即判失效（旧行为）。

## 飞书机器人配置

推荐方式是在桌面客户端点击“扫码创建并绑定”：

- 服务端调用飞书 `/oauth/v1/app/registration` 完成 `init -> begin -> poll` 注册流程。
- 注册请求使用 `archetype=PersonalAgent`，依赖飞书的 Agent/自动回复机器人模板创建应用并预置机器人相关配置。
- 客户端展示扫码链接并自动轮询授权结果。
- 授权成功后，服务端保存新应用的 `appId`、`appSecret`，探测 bot 信息，并立即启动该 bot 的长连接。

如果扫码创建出的应用仍然无法收到消息，需要到飞书开放平台检查模板是否已经生效：机器人能力、长连接事件订阅、`im.message.receive_v1` 事件、发消息权限和应用发布状态。

也可以手动绑定已有应用。手动绑定时，DogeBot 只能使用你填入的 `appId/appSecret` 建立长连接，不能替你修改开放平台后台配置。

在飞书开放平台创建或配置自建应用：

- 开启机器人能力。
- 开通接收消息和机器人发消息相关权限，例如接收单聊消息、接收群聊中 @ 机器人消息、以机器人身份发消息。
- 在事件订阅中选择“使用长连接接收事件”。
- 添加 `im.message.receive_v1` 事件。
- 发布应用版本，使权限和事件订阅生效。
- 使用长连接模式时，服务端会通过 `@larksuiteoapi/node-sdk` 的 `WSClient` 建立连接。
- 如需 webhook 兜底，可将事件回调地址配置为 `https://<your-public-server>/feishu/webhook/<botId>`。

在桌面客户端绑定 bot 时需要填写：

- `name`：本地展示名称。
- `appId`：飞书应用 App ID。
- `appSecret`：飞书应用 App Secret。
- `domain`：`feishu` 或 `lark`。
- `verificationToken`：可选，webhook 校验使用。
- `encryptKey`：可选，预留给加密事件使用。

## 机器人命令

所有飞书机器人文字命令的用法统一维护在 [`bot-command.md`](./bot-command.md)，包括 `/users`、`/douyin`、`/set-default` 和 `/add-cron`。

## 宝塔面板部署

推荐用宝塔的 Node 项目或 PM2 管理器长期运行 `apps/server/dist/src/index.js`。飞书事件接收走服务端主动发起的 WebSocket 长连接，不要求服务器有公网入口；但桌面客户端如果不在同一台机器上，需要能访问服务端 HTTP API。

服务器准备：

```bash
cd /www/wwwroot
git clone <your-repo-url> DogeBot
cd DogeBot/apps/server
pnpm install
pnpm build
pnpm prune --prod
```

`pnpm prune --prod` 会在构建后移除 `typescript`、`tsx` 等开发依赖，减少服务端长期运行时的磁盘占用。如果你在本地构建后只上传 `dist`，服务器上也可以只执行 `pnpm install --prod`。

创建固定数据目录。SQLite 数据库建议放在项目目录外，避免后续更新代码时误删：

```bash
mkdir -p /home/Code/DogeBot-data
cd /home/Code/DogeBot/apps/server
DOGEBOT_DATA_DIR=/home/Code/DogeBot-data pnpm add-user admin 'change-me'
```

宝塔 Node 项目配置：

- 项目目录：`/home/Code/DogeBot/apps/server`
- 启动文件：`dist/src/index.js`
- 启动命令：`node dist/src/index.js`
- 运行端口：`3000`，或自定义后同步设置 `PORT`
- Node 版本：`24` 及以上；宝塔 / PM2 使用的实际运行版本也必须满足贴纸依赖要求。
- 环境变量：`PORT=3000`
- 环境变量：`DOGEBOT_DATA_DIR=/home/Code/DogeBot-data`
- 环境变量：`DOGEBOT_AUTH_SECRET=<一段足够长的随机字符串>`
- 环境变量：`DOGEBOT_FEISHU_DEBUG=0`

如果用 PM2 命令启动：

```bash
cd /home/Code/DogeBot/apps/server
PORT=3000 \
DOGEBOT_DATA_DIR=/home/Code/DogeBot-data \
DOGEBOT_AUTH_SECRET='<一段足够长的随机字符串>' \
DOGEBOT_FEISHU_DEBUG=0 \
pm2 start dist/src/index.js --name dogebot-server --update-env
pm2 save
```

更新代码后重新构建并重启：

```bash
cd /home/Code/DogeBot
git pull
cd apps/server
pnpm install
pnpm build
pnpm prune --prod
pm2 restart dogebot-server --update-env
```

注意事项：

- 不要在根目录执行 `pnpm install`，也不要让宝塔自动用 npm 安装依赖；服务端是独立项目，应在 `apps/server` 目录执行 `pnpm install`。构建完成后可执行 `pnpm prune --prod` 减少磁盘占用。
- SQLite 访问使用原生 `node:sqlite` 模块，Node 运行版本需满足上述要求；仅上传构建产物时，也需检查服务器上的 Node 运行版本。
- 如果只给桌面客户端内网访问，可以不配置宝塔反向代理；如果需要公网访问登录 API，再在宝塔里反向代理到 `http://127.0.0.1:3000`，并配置 HTTPS。
- 飞书长连接只需要服务器能主动访问公网，不需要配置公网 webhook URL。

## 常用命令

```bash
cd apps/server && pnpm install   # 安装服务端依赖
cd apps/desktop && pnpm install  # 安装桌面端依赖
```

在 `apps/server` 中：

```bash
pnpm dev                  # 开发模式启动服务端
pnpm build                # 编译服务端
pnpm start                # 运行编译后的服务端
pnpm add-user <用户名> <密码> # 创建登录用户
```

在 `apps/desktop` 中：

```bash
pnpm dev          # 开发模式启动 Electron 客户端
pnpm build        # 编译 Electron 客户端运行资源
pnpm package:dir  # 只生成未压缩应用目录，便于本地快速验证
pnpm package:mac  # 打包 macOS 应用，输出 dmg 和 zip 到 release/
pnpm package:win  # 打包 Windows 应用，输出 nsis 安装包和 zip 到 release/
```

桌面端打包前先安装依赖：

```bash
cd /Users/bytedance/flux2/DogeBot/apps/desktop
pnpm install
```

macOS 打包：

```bash
cd /Users/bytedance/flux2/DogeBot/apps/desktop
pnpm package:mac
```

Windows 打包：

```bash
cd /Users/bytedance/flux2/DogeBot/apps/desktop
pnpm package:win
```

打包产物默认输出到 `apps/desktop/release/`。macOS 上打 mac 包可直接执行；Windows 包更推荐在 Windows 机器上执行 `pnpm package:win`，如果在 macOS 上交叉打 Windows 包，可能需要额外安装 `wine`。

## desktop 飞书群聊

桌面端提供「机器人 / 群聊 / 抖音监控 / 设置」工作区。群聊通过 server 主动读取飞书历史，用已有飞书长连接接收消息，再通过 SSE 推送到桌面端；支持群列表、历史翻页、话题、文本/图片发送与引用回复。

消息不写入数据库。desktop 仅在当前 renderer 内存中保留最近访问的 10 个会话，每群最多 300 条历史消息；所有群合计 16 MiB 的消息正文预算、16 MiB 的图片 Blob 预算。退出登录或真正退出应用后清空，不提供离线浏览和消息关键词搜索。

群历史需要 `im:message:readonly` 或 `im:message`，并额外开通 `im:message.group_msg`；群列表需要 `im:chat:read` 等群信息读取权限，成员名字读取可开通 `im:chat.members:read`；发送需要 `im:message:send_as_bot` 等机器人发送权限，图片上传需要 `im:resource`。如需展示其他机器人消息，申请 `im:message.group_msg.include_bot:read`。订阅 `im.message.receive_v1` 和 `im.message.recalled_v1`，发布配置后生效。

反向代理需为 `/api/feishu/chat-events` 关闭响应缓冲，保留长连接；客户端使用 Bearer 请求头鉴权。SSE 或飞书连接恢复后按需重新读取当前会话，不保留服务端重放日志。

具体接口、缓存和验收见 [飞书群聊实现方案](docs/2026-10-16/feishu-desktop-chat-implementation-plan.md)。
