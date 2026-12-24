import type { BrowserWindow } from 'electron';
import {
  DOUYIN_COLLECT_FOLDER_PAGE_URL,
  parseDouyinCollectsList,
  parseDouyinProfileSelf
} from '../../shared/douyin-account-sources.js';
import type { DouyinAccountSourcesInfo, DouyinCollectFolderInfo } from '../../shared/types.js';
import { logDouyin } from '../log.js';
import { douyinUserAgent } from './constants.js';
import { enableNetworkTracking, registerCdpMessageListener } from './debugger.js';
import { DOUYIN_COLLECT_FOLDERS_CACHE_MAX, state } from './state.js';
import { wait } from './tasks.js';
import { openLoginWindow } from './window.js';

const PROFILE_SELF_PATH = '/aweme/v1/web/user/profile/self/';
const COLLECTS_LIST_PATH = '/aweme/v1/web/collects/list/';
const ACCOUNT_REFRESH_WAIT_MS = 8_000;

let listenerRegistered = false;

function findPartitionForWindow(win: BrowserWindow): string | undefined {
  for (const runner of state.runners.values()) {
    if (runner.window === win) return runner.task.partition;
  }
  for (const [partition, loginWin] of state.loginWindows.entries()) {
    if (loginWin === win) return partition;
  }
  return undefined;
}

function findWindowForPartition(partition: string): BrowserWindow | undefined {
  const loginWin = state.loginWindows.get(partition);
  if (loginWin && !loginWin.isDestroyed()) return loginWin;
  for (const runner of state.runners.values()) {
    if (runner.task.partition === partition && runner.window && !runner.window.isDestroyed()) {
      return runner.window;
    }
  }
  return undefined;
}

function getOrCreateCache(partition: string): DouyinAccountSourcesInfo {
  let info = state.accountSourcesCache.get(partition);
  if (!info) {
    info = {
      partition,
      secUid: '',
      nickname: '',
      favoritingCount: 0,
      collectCount: 0,
      folders: [],
      hasMoreFolders: false,
      updatedAt: ''
    };
    state.accountSourcesCache.set(partition, info);
  }
  return info;
}

function mergeFolders(existing: DouyinCollectFolderInfo[], incoming: DouyinCollectFolderInfo[]): DouyinCollectFolderInfo[] {
  const map = new Map<string, DouyinCollectFolderInfo>();
  for (const folder of existing) map.set(folder.collectsId, folder);
  for (const folder of incoming) map.set(folder.collectsId, folder);
  return [...map.values()].slice(0, DOUYIN_COLLECT_FOLDERS_CACHE_MAX);
}

function matchAccountPath(rawUrl: string): 'profile' | 'collects' | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.hostname.endsWith('douyin.com')) return undefined;
    if (parsed.pathname === PROFILE_SELF_PATH) return 'profile';
    if (parsed.pathname === COLLECTS_LIST_PATH) return 'collects';
    return undefined;
  } catch {
    return undefined;
  }
}

export function initAccountSourcesListener() {
  if (listenerRegistered) return;
  listenerRegistered = true;
  const pending = new Map<string, { win: BrowserWindow; partition: string; kind: 'profile' | 'collects' }>();

  registerCdpMessageListener((win, method, params) => {
    if (win.isDestroyed()) return;
    if (method === 'Network.responseReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = params.response && typeof params.response === 'object'
        ? (params.response as { url?: unknown })
        : undefined;
      const url = typeof response?.url === 'string' ? response.url : '';
      const kind = requestId && url ? matchAccountPath(url) : undefined;
      if (!kind) return;
      const partition = findPartitionForWindow(win);
      if (!partition) return;
      pending.set(`${win.id}:${requestId}`, { win, partition, kind });
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId) return;
      const key = `${win.id}:${requestId}`;
      const entry = pending.get(key);
      if (!entry) return;
      pending.delete(key);
      if (entry.win.isDestroyed()) return;
      void entry.win.webContents.debugger
        .sendCommand('Network.getResponseBody', { requestId })
        .then((res) => {
          const result = res as { body?: unknown; base64Encoded?: unknown };
          if (typeof result.body !== 'string') return;
          const body = result.base64Encoded
            ? Buffer.from(result.body, 'base64').toString('utf8')
            : result.body;
          const current = getOrCreateCache(entry.partition);
          const nowIso = new Date().toISOString();
          if (entry.kind === 'profile') {
            const profile = parseDouyinProfileSelf(body);
            if (!profile) return;
            current.secUid = profile.secUid;
            current.nickname = profile.nickname;
            current.favoritingCount = profile.favoritingCount;
            current.collectCount = profile.collectCount;
            current.updatedAt = nowIso;
            logDouyin('account profile discovered', {
              partition: entry.partition,
              favoritingCount: profile.favoritingCount,
              collectCount: profile.collectCount
            });
            return;
          }
          const parsed = parseDouyinCollectsList(body);
          if (!parsed) return;
          current.folders = mergeFolders(current.folders, parsed.folders);
          current.hasMoreFolders = parsed.hasMore;
          current.updatedAt = nowIso;
          logDouyin('account collect folders discovered', {
            partition: entry.partition,
            added: parsed.folders.length,
            total: current.folders.length,
            hasMore: parsed.hasMore
          });
        })
        .catch(() => undefined);
    }
  });
}

export function listDiscoveredAccountSources(partition: string): DouyinAccountSourcesInfo {
  const cached = state.accountSourcesCache.get(partition);
  if (!cached) {
    return {
      partition,
      secUid: '',
      nickname: '',
      favoritingCount: 0,
      collectCount: 0,
      folders: [],
      hasMoreFolders: false,
      updatedAt: ''
    };
  }
  return {
    ...cached,
    folders: [...cached.folders]
  };
}

async function checkLoginRequired(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  try {
    return Boolean(await win.webContents.executeJavaScript(`(() => {
      const loginButtons = Array.from(document.querySelectorAll('button')).filter((btn) => {
        const text = (btn.textContent || '').trim();
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && text === '登录';
      });
      const bodyText = document.body?.innerText || '';
      return bodyText.includes('登录后免费畅享高清视频') || bodyText.includes('扫码登录') || loginButtons.length > 0;
    })()`, true));
  } catch {
    return false;
  }
}

export async function refreshDiscoveredAccountSources(partition: string): Promise<DouyinAccountSourcesInfo> {
  initAccountSourcesListener();
  let win = findWindowForPartition(partition);
  if (!win) {
    win = openLoginWindow(partition);
  }
  // 先触发导航再非阻塞开启 Network.enable，避免 Electron 34 空渲染进程挂起。
  void enableNetworkTracking(win).catch(() => undefined);
  void win.loadURL(DOUYIN_COLLECT_FOLDER_PAGE_URL, { userAgent: douyinUserAgent }).catch(() => undefined);

  const startedAt = Date.now();
  const deadline = startedAt + ACCOUNT_REFRESH_WAIT_MS;
  while (Date.now() < deadline) {
    await wait(500);
    if (win.isDestroyed()) break;
    const current = listDiscoveredAccountSources(partition);
    if (current.secUid && current.folders.length > 0 && Date.now() - startedAt > 1_500) {
      break;
    }
    if (await checkLoginRequired(win)) {
      throw new Error('当前浏览器身份尚未登录抖音，请先扫码登录');
    }
  }

  // 若收藏夹存在分页，尝试向下滚动加载更多（最多 3 次）。
  for (let i = 0; i < 3; i += 1) {
    const snapshot = listDiscoveredAccountSources(partition);
    if (!snapshot.hasMoreFolders || win.isDestroyed()) break;
    await win.webContents.executeJavaScript('window.scrollTo(0, document.body.scrollHeight);', true).catch(() => undefined);
    await wait(1_500);
  }

  return listDiscoveredAccountSources(partition);
}
