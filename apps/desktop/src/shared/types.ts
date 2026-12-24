// 在 main 与 renderer 之间共享的桌面能力与抖音监听类型。

export type DesktopWindowState = {
  maximized: boolean;
  focused: boolean;
  visible: boolean;
};

export type DesktopWindowBridge = {
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  getState: () => Promise<DesktopWindowState>;
  onStateChanged: (listener: (state: DesktopWindowState) => void) => () => void;
};

export type DesktopStartupSettings = {
  available: boolean;
  enabled: boolean;
  unavailableReason?: 'development' | 'platform';
  requiresApproval?: boolean;
};

export type DesktopSettingsBridge = {
  getStartup: () => Promise<DesktopStartupSettings>;
  setStartup: (enabled: boolean) => Promise<DesktopStartupSettings>;
};

export type DouyinTaskKind = 'account-source' | 'im-group' | 'http-list';

export type DouyinAccountSourceType = 'collect-folder' | 'all-collects' | 'likes';

export type DouyinAccountCaptureStrategy = 'page-hook' | 'cdp-network';

export type DouyinAccountDiagnosticCode =
  | 'ok'
  | 'running'
  | 'login_required'
  | 'capture_timeout'
  | 'empty_aweme_list'
  | 'click_failed'
  | 'cdp_attach_failed'
  | 'cdp_body_failed';

export type DouyinAccountDiagnostic = {
  strategy: DouyinAccountCaptureStrategy;
  level: 'info' | 'warning' | 'error';
  code: DouyinAccountDiagnosticCode;
  message: string;
  detail?: string;
  suggestedStrategy?: DouyinAccountCaptureStrategy;
  updatedAt: string;
};

export type DouyinCollectFolderInfo = {
  collectsId: string;
  name: string;
  totalNumber: number;
  status?: number;
  updatedAt: string;
};

export type DouyinAccountSourcesInfo = {
  partition: string;
  secUid: string;
  nickname: string;
  favoritingCount: number;
  collectCount: number;
  folders: DouyinCollectFolderInfo[];
  hasMoreFolders: boolean;
  updatedAt: string;
};

export type DouyinImStrategy = 'network-proto' | 'dom-fiber';

export type DouyinImDiagnosticCode =
  | 'ok'
  | 'connecting'
  | 'login_required'
  | 'cdp_attach_failed'
  | 'ws_not_connected'
  | 'ws_disconnected'
  | 'proto_decode_failed'
  | 'group_not_found'
  | 'portal_not_found'
  | 'message_list_not_found'
  | 'fiber_unavailable'
  | 'observer_lost'
  | 'page_error';

export type DouyinImDiagnostic = {
  strategy: DouyinImStrategy;
  level: 'info' | 'warning' | 'error';
  code: DouyinImDiagnosticCode;
  message: string;
  detail?: string;
  suggestedStrategy?: DouyinImStrategy;
  updatedAt: string;
};

export type DouyinImGroupInfo = {
  conversationId: string;
  conversationShortId: string;
  name: string;
  updatedAt: string;
};

// 主进程接收的单任务配置（每任务自持 partition / 定时 / 显隐 / 窗口回收策略）。
export type DouyinTaskConfig = {
  id: string;
  partition: string;
  taskKind?: DouyinTaskKind;
  accountSourceType?: DouyinAccountSourceType;
  accountCaptureStrategy?: DouyinAccountCaptureStrategy;
  accountFolderId?: string;
  accountFolderName?: string;
  clickTargetText?: string;
  imStrategy?: DouyinImStrategy;
  imGroupId?: string;
  imGroupName?: string;
  imIncludeHistory?: boolean;
  favoriteUrl: string;
  collectListUrl: string;
  requestUrlFilter: string;
  clickText: string;
  skipClick: boolean;
  runHidden: boolean;
  showOnClickFailure: boolean;
  shortIntervalSeconds: number;
  longIntervalSeconds: number;
  retryLimit: number;
  destroyOnStop: boolean;
};

// renderer 侧「新任务默认值」用（顶部全局配置）。
export type DouyinMonitorSharedConfig = {
  hidden?: boolean;
  showOnClickFailure?: boolean;
  shortIntervalSeconds?: number;
  longIntervalSeconds?: number;
  retryLimit?: number;
};

// 单个任务的运行时状态（每任务独立，取代原全局 DouyinMonitorState）。
export type DouyinTaskState = {
  taskId: string;
  running: boolean;
  mode: 'short' | 'long';
  currentIntervalSeconds: number;
  shortIntervalSeconds: number;
  longIntervalSeconds: number;
  sameIdsCount: number;
  retryLimit: number;
  nextRunAt: string;
  tickRunning: boolean;
  windowOpen: boolean;
  hidden: boolean;
  activeTaskLabel: string;
  taskKind?: DouyinTaskKind;
  accountCaptureStrategy?: DouyinAccountCaptureStrategy;
  accountDiagnostic?: DouyinAccountDiagnostic;
  imStrategy?: DouyinImStrategy;
  imConnected?: boolean;
  imDiagnostic?: DouyinImDiagnostic;
  imMatchedCount?: number;
};

// 用户可自定义增删的浏览器 partition（登录态按 partition 共享）。
export type DouyinPartition = {
  id: string;
  name: string;
};
