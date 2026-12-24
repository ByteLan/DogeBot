# @dogebot/desktop

`@dogebot/desktop` 是 DogeBot 的 Electron 桌面客户端。它连接 `@dogebot/server`，用于登录服务端并管理当前用户绑定的飞书机器人。

## 主要能力

- 填写服务端 URL、用户名、密码登录。
- 保存服务端 URL 和登录 token 到本地 `localStorage`。
- 查询当前用户绑定的飞书 bot。
- 展示每个 bot 的服务端长连接状态。
- 手动创建新的飞书 bot 绑定。
- 通过扫码创建新的飞书机器人并自动绑定。
- 探测 bot 凭证是否有效。
- 删除当前用户的 bot 绑定。
- 展示每个 bot 的 webhook 兜底地址。
- 监听并同步抖音收藏列表，支持多个活跃任务按顺序执行。

## 目录结构

```text
apps/desktop/
├── src/
│   ├── index.html  # 页面结构和样式
│   ├── main.ts     # Electron 主进程入口
│   ├── renderer.tsx # React 页面交互和服务端 API 调用
│   └── style.css   # 前端样式
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml # 仅用于 pnpm 11 allowBuilds，不连接 server
├── vite.config.ts
└── tsconfig.json
```

产品能力与交互以[产品规格索引](../../product-spec/README.md)为入口，桌面窗口和设置见[桌面规格](../../product-spec/desktop/README.md)。

## 开发命令

```bash
pnpm install
pnpm dev
```

安装依赖并启动 Electron 客户端。

仓库声明使用 pnpm 11.3.0。Windows 与 WSL 使用不同的 `node_modules`：Windows 工作副本只从 Windows 终端安装依赖；需要 WSL 测试时，在 Linux 文件系统内使用独立副本。不要直接在 `/mnt/c` 的同一依赖目录中交替安装。若已经混用并出现 `.ignored` 路径的 EPERM，应先从 WSL 移开旧 `node_modules`，再回到 Windows 执行 `pnpm.cmd install --frozen-lockfile`。处理记录见[Windows 安装修复](../../docs/2026-10-17/windows-pnpm-install-repair.md)。

```bash
pnpm build
```

编译 Electron 主进程，并通过 Vite 将 React 前端打包为 `dist/index.html` 和 `dist/assets/*`。

## 使用方式

先启动服务端：

```bash
cd ../server
pnpm dev
```

再启动桌面客户端：

```bash
cd ../desktop
pnpm dev
```

客户端启动后填写：

- 服务端 URL：默认 `http://127.0.0.1:3000`。
- 用户名：通过服务端 `pnpm add-user` 创建。
- 密码：创建用户时设置的密码。

登录成功后，可以在页面中绑定飞书 bot。

## 设置

左侧导航的「设置」位于「抖音监控」下方，修改后自动保存，仅对当前设备生效。

- **常规 / 开机自启**：默认关闭。Windows、macOS 安装版通过 Electron 的系统登录项 API 设置，界面读取系统实际状态；开发模式和其他系统禁用该开关，不注册开发版 Electron。macOS 若需要系统批准，页面会提示到系统设置中允许。
- **聊天 / 自己发出的消息气泡**：默认右侧，可切换为左侧；群聊和话题即时生效，操作与时间始终位于气泡另一侧。偏好保存于本地 `dogebot.ownMessageAlignment`，切换不会重建聊天缓存或清除草稿。
- **聊天 / 消息收取方式**：默认「始终收取」，切换页面或隐藏窗口后继续收取。选择「仅查看群聊时收取」后，仅群聊 Tab 被选中且主窗口显示、未最小化时订阅；离开、隐藏到托盘或最小化到 Dock 会暂停，窗口失焦不暂停。新增「从不自动收取」后，不连接实时通道、不因切页或换群自动查询，只在手动刷新时读取。偏好保存于 `dogebot.chatReceiveMode`。

按需模式暂停时保留当前群、话题、内存缓存、草稿、引用和附件，并让已经提交的发送、上传、撤回继续完成；停止后台只读请求与重连。返回后主动校准当前会话与话题；正在阅读旧历史时保留位置，通过各自的「查看最新」入口同步，不假装已经补齐全部历史。暂停期间没有实时新消息提示，红点与新消息提示不代表飞书个人账号的精确未读数。server 的飞书长连接与机器人业务始终独立运行。

手动模式先刷新群列表，选择群仅展示内存缓存，再点击会话或话题刷新；会话刷新同时更新已打开的话题。加载更多、点击图片和引用详情仍可按需读取，图片进入可视区不自动下载。发送、上传、撤回正常工作，但完成后不附带消息刷新；页面显示「仅手动刷新」，不显示为实时同步。

开机自启读取与修改使用固定的 `settings:get-startup` / `settings:set-startup` IPC，仅允许主窗口的本地应用页面调用。聊天历史仍只缓存在内存中。

## 调试与网络抓包（开发排障）

桌面端默认不开放任何调试端口。仅在开发排障时通过环境变量显式开启本地调试服务（严格绑定 `127.0.0.1`，不修改 `preload`/`renderer` IPC 边界，远程网页无法访问）：

- `DOGEBOT_DEBUG_PORT`：1–65535，设置后在主进程启动本地 HTTP 调试服务，支持窗口列表、打开抖音窗口、导航、脚本求值、DOM 查询/快照、点击/输入、截图、CDP 命令透传，以及 HTTP/WebSocket 网络抓包控制与有界内存查询。
- `DOGEBOT_DEBUG_TOKEN`：可选，设置后调试服务校验 `x-debug-token` 或 `Authorization: Bearer <token>`。
- `DOGEBOT_REMOTE_DEBUGGING_PORT`：可选，1–65535，设置后向 Chromium 传递 `--remote-debugging-port`。

配套零依赖命令行脚本：`apps/desktop/scripts/debug-cli.mjs`（如 `DOGEBOT_DEBUG_PORT=19222 node scripts/debug-cli.mjs health`）。

启动调试服务后默认捕获 `frontier-im.douyin.com` 的 WebSocket 帧，按连接打印所有可解码的群聊消息（含完整 `content`、`ext`、空正文、重复包和撤回）。日志含群聊内容和用户标识，仅在本机排障时使用，建议设置随机 `DOGEBOT_DEBUG_TOKEN`。正常启动不打印这些 payload。

在 `apps/desktop` 运行 `pnpm build` 后，使用与调试客户端相同的端口和令牌执行 `node scripts/debug-cli.mjs im-payloads`，以每行一个 JSON 回查内存中的群聊消息。可选 `--group <conversation_id>`、`--windowId <窗口编号>`、`--sinceSeq <帧序号>`、`--follow`。默认保留最近 1000 个 WS 帧，每帧最多 2 MiB。原帧可用 `ws-frames --sinceSeq <上一帧序号> --payload true` 查询。用 `capture-stop` 停止、`capture-clear` 清空；重新指定 `capture-start` 参数会覆盖默认过滤条件。

## 抖音收藏监听

桌面端支持多个独立监听任务，每个任务拥有独立窗口、调度周期、显示策略和启动/停止开关；使用相同浏览器身份（partition）的任务共享抖音登录态，不同身份相互隔离。

- 在「运行设置」管理身份和新任务默认值；默认短间隔 10 秒、长间隔 60 秒、连续无变化阈值 3 次，默认值修改不影响已有任务。
- 每任务配置收藏页、收藏接口基础路径、完整请求 URL 包含筛选和 `clickText`，可选择只刷新不点击、后台隐藏、点击失败显示及停止后销毁窗口。
- URL 字段支持输入、历史选择和删除非默认历史项；执行中匹配的 fetch/XHR 响应会继续捕获。
- 提取 `aweme_list[].aweme_id` 后提交 `/api/douyin/aweme-records`；server 按 `(user_id, click_text, aweme_id)` 去重，只有真正新增项触发对应分组的飞书订阅，不补发库存。
- 支持三种添加来源方式：
  1. **收藏夹 / 喜欢（可视化直选，双栈，新任务默认）**：一键读取当前登录账号的「我的喜欢」「全部收藏」及全部具体收藏夹（含准确 `collects_id_str` 与视频数），支持自定义入库分组名与真实收藏夹点击名分离；默认优先 **方案一 `page-hook`（现有稳定 `fetch`/`XHR` hook）**，备选 **方案二 `cdp-network`（CDP 内核网络层完整响应体）**，两侧均内置错误检测与一键切换重启提示。
  2. **抖音群聊 IM（双栈）**：默认优先 **方案 B（CDP 监听 `frontier-im.douyin.com` WS + `imapi.douyin.com` Protobuf 解码）**，单窗口支持按 `conversation_id` 监听指定群聊。「读取群列表」会合并初始化接口 `get_message_by_init`、会话详情接口及消息面板中的群聊。备选 **方案 A（常驻页面 DOM `MutationObserver` + React Fiber）**。两侧均内置错误检测与一键切换重启提示。
  3. **自定义链接匹配（兜底）**：完整保留原有 `favoriteUrl` / `collectListUrl` / `requestUrlFilter` 手动配置与历史记录。

完整任务配置、调度和异常交互见[监听产品规格](../../product-spec/douyin/monitor.md)，入库和分发规则见[分发规格](../../product-spec/douyin/library-and-delivery.md)。

## 扫码创建飞书 bot

推荐使用“扫码创建并绑定”：

- 选择 `feishu` 或 `lark` 域名。
- 点击“扫码创建并绑定”。
- 客户端展示扫码链接并自动轮询授权结果。
- 授权成功后，服务端会自动保存新 bot，并启动对应长连接。
- 如果授权后长连接正常但收不到消息，需要到飞书开放平台确认模板是否已经完成机器人能力、长连接事件订阅、消息事件和权限发布。

## 手动绑定飞书 bot

创建 bot 绑定时需要填写：

- 名称：本地展示名称。
- 域名：`feishu` 或 `lark`。
- App ID：飞书开放平台应用的 App ID。
- App Secret：飞书开放平台应用的 App Secret。
- Verification Token：可选，用于 webhook 校验。
- Encrypt Key：可选，预留给加密事件。

绑定成功后，服务端会为该 bot 启动独立飞书 WebSocket 长连接。

手动绑定已有应用前，请先在飞书开放平台完成配置：

- 开启机器人能力。
- 开通接收单聊消息、接收群聊中 @ 机器人消息、以机器人身份发消息等权限。
- 在事件订阅中选择长连接模式。
- 添加 `im.message.receive_v1` 事件。
- 发布应用版本。

## 注意事项

- 客户端负责绑定管理和群聊界面，通过 server 访问飞书，不直接持有应用凭证。
- 所有飞书事件处理都在服务端完成。
- 删除 bot 绑定后，服务端会关闭对应 bot 的长连接。
- 抖音监听依赖本机 Electron 会话和页面内 hook；如果长期收不到接口返回，优先检查 Douyin 窗口是否登录、任务的 `collectListUrl` 和请求 URL 筛选字符串是否匹配实际请求。

## 飞书群聊工作区

主窗口使用 32px 标题栏。Windows/Linux 移除原生标题栏与窗口菜单，右上角使用自定义最小化、最大化/还原、关闭按钮，最小化和关闭隐藏到托盘。macOS 采用 `titleBarStyle: 'hidden'` 保留左上角原生红黄绿按钮，并为其预留空间，黄色按钮最小化到 Dock，绿色按钮保留系统全屏行为；系统菜单保留应用、编辑和窗口功能及标准快捷键。拖动顶部空白区域移动窗口，双击遵循平台的窗口行为；点击托盘或 macOS Dock 图标恢复，真正退出使用托盘菜单「退出」或 macOS 应用菜单。`F12` 仍可打开开发者工具，登录页与各工作区共用窗口操作。

工作区采用左侧导航、群聊列表和会话内容三栏布局，聊天区占满窗口高度。长群名单行省略，已访问会话显示最近消息摘要；消息带发送者头像，当前机器人发出的消息靠右显示，连续消息合并间距。

鼠标悬浮或键盘聚焦消息时，在气泡外侧展示操作与时间：右侧气泡放在左边，左侧气泡放在右边，连续消息也可查看各自时间。发送者名字不再为隐藏时间预留空白。窄窗口和话题内为操作区预留宽度，避免越界；复制成功显示勾选反馈。`FeishuChatPanel` 的 `ownMessageAlignment` 参数支持 `'left' | 'right'`（默认右侧），由设置页面控制；身份判断、气泡颜色和撤回权限与位置独立。

自己消息的悬浮操作提供「撤回」，首次点击弹出二次确认；勾选「5 分钟内不再提醒」并成功撤回后，当前登录会话在 5 分钟内直接执行撤回，到期自动恢复确认。免提醒仅存在内存，切换服务端或登录凭证后清空，不保存消息数据。撤回成功会同步到主聊天、话题、引用详情和其他在线客户端，并释放图片缓存；失败时保留原内容并显示错误，不自动重试。撤回时限遵循企业管理员配置，详见 [飞书撤回消息](https://open.feishu.cn/document/server-docs/im-v1/message/delete)。

引用回复会聚焦对应输入框，`Esc` 取消引用，`Enter` 发送，`Shift+Enter` 换行，并兼容中文输入法确认。

主聊天和话题使用独立输入区：打开话题不会改变主聊天输入框的发送目标；话题面板在较窄窗口内覆盖会话右侧，保留独立的发送按钮。

登录后点击「群聊」并选择机器人；自动收取模式下选择群即可读取历史，「从不自动收取」则先刷新群列表、选择群后再手动刷新消息。支持向上加载历史、查看话题、文本与图片发送、引用/话题回复、复制文本和图片预览；发送身份始终是所选机器人。图片可选择、粘贴或拖拽，最大 10 MiB，图片和文字分别发送。

- 内存缓存跨机器人合计最近访问的 10 个群，后台新消息不改变访问顺序。
- 每群主线、话题、引用详情合计最多 300 条历史实体；待发送动作最多 3 个，单独展示。
- 主线与各话题分别保存草稿、附件和引用；切群、关闭话题和暂停均保留缓存内的编辑状态。每群保留最近 10 个话题窗口，待发送图片合计限 16 MiB，超限会提示先发送或移除附件。
- 消息缓存估算预算共 16 MiB，图片 Blob 预算共 16 MiB。浏览更早历史时会释放离开视图的页，仍可通过飞书重新加载。
- 断线恢复后校准当前最新页；阅读旧历史时用「返回最新」重建窗口，不把中间有缺口的两段消息直接拼接。
- 消息、草稿和图片不会保存到 localStorage、IndexedDB 或文件。窗口隐藏到托盘时内存仍在；退出账号、重载 renderer 或真正退出应用后清空。
- 未支持的消息类型显示摘要；卡片提供文本/成员列表摘要，不运行第三方卡片按钮。没有离线查看、关键词搜索、个人飞书身份发送或脱机发送队列。
- 若提示“发送结果待确认”，先刷新最新消息，再决定是否使用同一发送编号重试，避免不确定结果的重复发送。

在 `apps/desktop` 下运行 Vitest，覆盖缓存、竞态、分页、SSE 解析及模拟 DOM 中的编辑交互；同时检查测试与相关源码类型：

```bash
pnpm test
```

飞书权限及 SSE 部署要求见 [server 文档](../server/README.md)，具体设计见 [实现方案](../../docs/2026-10-16/feishu-desktop-chat-implementation-plan.md)。

消息缓存裁剪使分页链失效时，会显示「历史缓存已裁剪，重新加载历史」；点击重建最新页后可继续加载更早消息。[本轮修复与验证](../../docs/2026-10-17/chat-review-fixes-and-vitest.md)。

消息收取模式、后台暂停与恢复校准的设计和验证范围见 [消息收取策略方案](../../docs/2026-10-17/feishu-chat-receive-policy-plan.md)。

「从不自动收取」的设计与验证见[手动收取方案](../../docs/2026-10-17/feishu-chat-manual-receive-plan.md)。
