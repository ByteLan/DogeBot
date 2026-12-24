import type {
  DesktopSettingsBridge,
  DesktopWindowBridge,
  DouyinAccountCaptureStrategy,
  DouyinAccountDiagnostic,
  DouyinAccountSourceType,
  DouyinAccountSourcesInfo,
  DouyinCollectFolderInfo,
  DouyinImDiagnostic,
  DouyinImGroupInfo,
  DouyinImStrategy,
  DouyinMonitorSharedConfig,
  DouyinPartition,
  DouyinTaskConfig,
  DouyinTaskKind,
  DouyinTaskState
} from '../shared/types';

export type {
  DouyinAccountCaptureStrategy,
  DouyinAccountDiagnostic,
  DouyinAccountSourceType,
  DouyinAccountSourcesInfo,
  DouyinCollectFolderInfo,
  DouyinImDiagnostic,
  DouyinImGroupInfo,
  DouyinImStrategy,
  DouyinMonitorSharedConfig,
  DouyinPartition,
  DouyinTaskKind,
  DouyinTaskState
};
export type DouyinMonitorTaskPayload = DouyinTaskConfig;

export type Bot = {
  id: number;
  name: string;
  appId: string;
  domain: string;
  botName: string | null;
  botOpenId: string | null;
  hasAdmin: boolean;
  webhookPath: string;
};

export type QrBegin = {
  deviceCode: string;
  qrUrl: string;
  interval: number;
  expireIn: number;
  domain: string;
};

export type Connection = {
  botId: number;
  status: string;
  error?: string;
};

export type LoginForm = {
  username: string;
  password: string;
};

export type BotForm = {
  name: string;
  domain: string;
  appId: string;
  appSecret: string;
  verificationToken: string;
  encryptKey: string;
};

export type DouyinTask = {
  id: string;
  enabled: boolean;
  partitionId: string;
  taskKind: DouyinTaskKind;
  accountSourceType: DouyinAccountSourceType;
  accountCaptureStrategy: DouyinAccountCaptureStrategy;
  accountFolderId: string;
  accountFolderName: string;
  accountSecUid: string;
  imStrategy: DouyinImStrategy;
  imGroupId: string;
  imGroupName: string;
  imIncludeHistory: boolean;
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

export type DouyinBridge = {
  openLogin: (partition: string) => Promise<void>;
  startTask: (task: DouyinMonitorTaskPayload) => Promise<void>;
  startAll: (tasks: DouyinMonitorTaskPayload[]) => Promise<void>;
  stopTask: (taskId: string, destroyWindow?: boolean) => Promise<void>;
  stopAll: () => Promise<void>;
  refreshTask: (taskId: string) => Promise<void>;
  setTaskHidden: (taskId: string, hidden: boolean) => Promise<void>;
  getTasksState: () => Promise<Record<string, DouyinTaskState>>;
  listImGroups: (partition: string) => Promise<DouyinImGroupInfo[]>;
  refreshImGroups: (partition: string) => Promise<DouyinImGroupInfo[]>;
  listAccountSources: (partition: string) => Promise<DouyinAccountSourcesInfo>;
  refreshAccountSources: (partition: string) => Promise<DouyinAccountSourcesInfo>;
  onClickResult: (listener: (data: unknown) => void) => () => void;
  onCollectsVideoList: (listener: (data: unknown) => void) => () => void;
  onTasksState: (listener: (data: Record<string, DouyinTaskState>) => void) => () => void;
};

export type DouyinEvent = {
  id: string;
  title: string;
  data: unknown;
};

export type DouyinCollectResult = {
  taskId?: string;
  taskClickText?: string;
  taskFavoriteUrl?: string;
  taskCollectListUrl?: string;
  taskRequestUrlFilter?: string;
  url?: string;
  status?: number;
  body?: string;
  error?: string;
  source?: string;
  receivedAt?: string;
  awemeIds?: string[];
  changed?: boolean;
};

export type DouyinClickResult = {
  taskId?: string;
  taskClickText?: string;
  clicked?: boolean;
  reason?: string;
  text?: string;
  skipped?: boolean;
  clickedAt?: string;
};

declare global {
  interface Window {
    desktopSettings?: DesktopSettingsBridge;
    desktopWindow?: DesktopWindowBridge;
    douyin?: DouyinBridge;
  }
}
