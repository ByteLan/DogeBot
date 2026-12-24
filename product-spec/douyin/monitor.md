# 收藏监听与浏览器身份

## 页面与任务

入口：desktop「抖音监控」。顶部提供新增任务、开始全部、停止全部和运行状态；「运行设置」内管理浏览器身份及新任务默认值。每个任务可独立开始、停止、立即刷新、显示/隐藏窗口并查看运行事件。

每任务拥有独立窗口和调度器，可同时运行多个任务；当前不是多个任务共享同一窗口串行执行。浏览器身份（partition）决定登录态：同身份的任务共享登录，不同身份隔离；默认身份沿用 `persist:dogebot-douyin`，可新增身份并分别登录，默认身份不能删除。

删除自定义身份会把引用它的任务配置改为默认身份；此操作移除身份配置，不清除原 partition 在磁盘上的登录数据。

## 配置规格

| 字段 | 规则与默认值 |
| --- | --- |
| 启用、浏览器身份 | 新任务启用，默认使用内置身份；“开始全部”使用启用的任务 |
| 收藏页 URL | 每轮打开的页面，默认指向自己的收藏页；支持输入及历史选择 |
| 收藏接口 URL | 按 `origin + pathname` 匹配，默认收藏视频列表接口；支持历史选择 |
| 请求 URL 筛选 | 对完整请求 URL 做包含匹配，通常填写收藏集参数；内置示例需按实际目标配置 |
| 点击文案 `clickText` | 用于页面点击及服务端入库分组；不点击模式也需明确业务分组 |
| 不点击，仅刷新 | 默认关闭；开启后仍打开页面并监听匹配接口 |
| 短间隔 / 长间隔 | 默认 10 秒 / 60 秒；每任务独立 |
| 连续无变化阈值 | 默认 3 次，达到后改用长间隔；收到变化后回到短间隔 |
| 后台隐藏 / 点击失败显示 | 均默认关闭，可按任务设置 |
| 停止后销毁窗口 | 默认开启；删除任务强制销毁其窗口与运行状态 |

顶部默认值只影响之后新增任务，不批量修改已有任务；旧配置按兼容规则补齐。任务、身份列表、默认值及输入历史保存于当前设备。URL 相关历史在开始任务时记录，可删除非默认历史项。

## 执行与反馈

- 每轮打开目标页，等待页面就绪，再按配置点击；当前页面就绪等待、接口捕获等待、轮后暂停各为 5 秒，之后按当前间隔调度。
- 使用页面 fetch/XHR hook 观察响应，不阻塞原请求；匹配基础接口和筛选条件后解析 `aweme_list[].aweme_id`。监听运行期间的匹配响应也可捕获。
- 显示运行/停止、短/长周期、连续无变化次数、下次执行时间、窗口状态、点击和同步结果。点击失败可按任务设置弹出窗口以便检查。
- 捕获失败、页面/登录失效或网络错误应反馈当前任务问题，不能因此删除 server 已有视频。没有持久化的离线上传队列，不能承诺失败期间的数据必定补传。
- 停止解除定时与捕获等待；是否保留窗口遵循任务选项，浏览器持久登录态不因关闭任务窗口清空。

验收关注：多任务互不阻塞、partition 登录隔离/共享、匹配筛选、短长周期切换、停止/删除时窗口回收、新任务默认值不修改旧任务、上传失败提示。

## 三种监听来源

桌面端「抖音监控」支持三种添加来源方式，旧配置无 `taskKind` 时一律兼容归为 `http-list`；新增任务默认使用 `account-source`：

| 来源方式 | `taskKind` | 配置与底层链路 |
| --- | --- | --- |
| **收藏夹 / 喜欢（可视化直选，双栈）** | `account-source` | 点击「读取收藏夹与喜欢」自动从 `/aweme/v1/web/user/profile/self/` 与 `/aweme/v1/web/collects/list/`（严格使用 19 位 `collects_id_str` 避免精度丢失）获取「我的喜欢」「全部收藏」与具体收藏夹名及数量。采集方案支持双栈隔离：**方案一 `page-hook`（默认优先，沿用现有 `douyin-preload.cjs` fetch/XHR hook）** 与 **方案二 `cdp-network`（备选，CDP `Network.getResponseBody` 完整无截断读取）**。连续 2 轮捕获超时、点击失败、响应空 `aweme_id` 或 CDP 异常时提示一键切换并重启；未登录优先提示扫码登录。具体收藏夹支持将页面点击名 `clickTargetText` 与服务端入库分组名 `clickText` 分离 |
| **抖音群聊 IM（可视化直选，双栈）** | `im-group` | 默认方案 B（CDP 协议解码），备选方案 A（DOM `MutationObserver` + React Fiber），带双向错误检测与一键切换提示 |
| **自定义链接匹配（高级兜底）** | `http-list` | 保留完整 `favoriteUrl`、`collectListUrl`、`requestUrlFilter`、`clickText`、`skipClick` 手动配置与历史记录 |

## 监听类型：抖音群聊 IM 监听（双栈）

除了收藏/喜欢列表等 HTTP 接口监听（`http-list`，默认），任务可切换为 **抖音群聊 IM 监听**（`im-group`），支持两套监听栈并默认优先方案 B：

| 字段 / 行为 | 规则与默认值 |
| --- | --- |
| 监听方案 `imStrategy` | 默认 `network-proto`（方案 B：CDP 网络协议解码）；备选 `dom-fiber`（方案 A：常驻页面 DOM `MutationObserver` + React Fiber） |
| 目标群 `imGroupId` / `imGroupName` | 「读取群列表」合并当前浏览器身份下 `get_message_by_init`、`get_info_list`、`get_info` 返回的群目录和消息面板中可见的群。只收录群聊，按 `conversation_id` 去重，同名不同 ID 的群分别展示。已指定 ID 时不按同名群替代 |
| 入库分组 `clickText` | 与接口监听共用 `/api/douyin/aweme-records` 入库分组与飞书订阅分发 |
| 首次拉取历史视频 `imIncludeHistory` | 默认关闭：仅上报启动时间水位线（`createTimeMs >= startedAtMs`）之后的新消息，防止历史消息刷屏 |
| 去重与提取 | 按 `server_message_id` 去重（消除 `frontier-im.douyin.com` 多连接重复推送）；提取 `msg_type` `8`/`105`/`114` 等卡片中的 `itemId` 以及文本中的直链与 `v.douyin.com` 短链。方案 B 的图文分享（`77`）正文未提供作品 ID 时读取扩展字段 `a:share_item_id`；控制消息和撤回通知不能凭该字段触发入库 |

初始化响应可分批返回，读取群目录时只解析会话元数据，不导入历史消息。消息面板兼容 `conversationId` / `conversationShortId` 与 `id` / `shortId` 两种字段格式。可选范围取决于当前抖音页面实际加载的会话。

### 双向错误检测与一键切换提示

- **方案 B（优先）**：常驻登录窗口无需打开聊天面板，只读监听 `wss://frontier-im.douyin.com/ws/v2` 的 `cmd=500` 推包与 `imapi.douyin.com` 消息响应。检测到 CDP 挂载失败、连续 3 次 Protobuf 解码失败、IM 长连接未建立/断开超过 20 秒或目标群未匹配时，展示警告/错误提示并提供 **「切换至方案 A 并重启」** 按钮。
- **方案 A（备选）**：自动打开消息面板并定位进入目标群聊，使用 `MutationObserver` + React Fiber 监听新渲染消息。检测到未找到消息面板、未找到目标群、消息容器丢失、React Fiber 不可读或监听中断时，展示提示并提供 **「切换至方案 B 并重启」** 按钮。
- 两者检测到未登录状态时均优先提示扫码登录，不误导切换方案。

代码：[配置与兼容](../../apps/desktop/src/renderer/storage.ts)、[页面](../../apps/desktop/src/renderer/components/DouyinMonitorCard.tsx)、[单任务 UI](../../apps/desktop/src/renderer/components/DouyinTaskCard.tsx)、[调度](../../apps/desktop/src/main/douyin/monitor.ts)、[捕获](../../apps/desktop/src/main/douyin/capture.ts)、[IM 协议解码](../../apps/desktop/src/shared/douyin-im-proto.ts)、[IM 监听](../../apps/desktop/src/main/douyin/im-monitor.ts)。
