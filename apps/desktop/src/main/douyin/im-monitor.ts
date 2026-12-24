import { gunzipSync } from 'node:zlib';
import type { BrowserWindow } from 'electron';
import {
  decodeDouyinImGroupsFromProto,
  decodeDouyinImHttpMessages,
  decodeDouyinImWsPushFrame,
  extractAwemeIdsFromImMessage,
  extractAwemeIdsFromText,
  shouldAcceptImMessage,
  type DecodedImMessage
} from '../../shared/douyin-im-proto.js';
import { DouyinIpc } from '../../shared/ipc-channels.js';
import type {
  DouyinImDiagnostic,
  DouyinImDiagnosticCode,
  DouyinImGroupInfo,
  DouyinImStrategy
} from '../../shared/types.js';
import { logDouyin } from '../log.js';
import { checkAndUpdateSeenIds } from './capture.js';
import { douyinUrl, douyinUserAgent } from './constants.js';
import {
  enableNetworkTracking,
  ensureWindowDebuggerAttached,
  registerCdpMessageListener
} from './debugger.js';
import {
  DOUYIN_IM_GROUP_CACHE_MAX,
  DOUYIN_IM_SEEN_MSG_IDS_MAX,
  state
} from './state.js';
import { wait } from './tasks.js';
import type { DouyinRunner } from './types.js';
import { ensureRunnerWindow, openLoginWindow, showDouyinWindowNow } from './window.js';

const IM_GROUP_INFO_PATHS = [
  '/v2/conversation/get_info_list',
  '/v2/conversation/get_info'
];

const IM_MESSAGE_PATHS = [
  '/v1/message/get_by_conversation',
  '/v1/message/get_message_by_init',
  '/v1/message/get_message_by_index_v2_range/',
  '/v1/message/send',
  '/v3/message/get_user_message'
];

const IM_WS_HOST = 'frontier-im.douyin.com';
const IM_API_HOST = 'imapi.douyin.com';
const PROTO_FAIL_THRESHOLD = 3;
const WS_CONNECT_TIMEOUT_MS = 20_000;
const IM_CLOCK_SKEW_GRACE_MS = 3_000;
const NETWORK_HEALTH_CHECK_INTERVAL_MS = 10_000;
const NETWORK_HEALTH_FIRST_DELAY_MS = 15_000;
const DOM_DRAIN_INTERVAL_MS = 2_000;
const GROUP_REFRESH_WAIT_MS = 8_000;
const SHORT_URL_TIMEOUT_MS = 5_000;
const SHORT_URL_MAX_REDIRECTS = 3;

let groupListenerRegistered = false;
let statePublisher: (() => void) | undefined;
const windowActiveImWs = new WeakMap<BrowserWindow, Map<string, string>>();
const windowNonImWs = new WeakMap<BrowserWindow, Set<string>>();
const navResetAttached = new WeakSet<BrowserWindow>();

function getOrCreateWindowImWs(win: BrowserWindow): Map<string, string> {
  let map = windowActiveImWs.get(win);
  if (!map) {
    map = new Map<string, string>();
    windowActiveImWs.set(win, map);
  }
  return map;
}

function getOrCreateWindowNonImWs(win: BrowserWindow): Set<string> {
  let set = windowNonImWs.get(win);
  if (!set) {
    set = new Set<string>();
    windowNonImWs.set(win, set);
  }
  return set;
}

function attachNavResetListener(win: BrowserWindow) {
  if (navResetAttached.has(win) || win.isDestroyed()) return;
  navResetAttached.add(win);
  win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      windowActiveImWs.get(win)?.clear();
      windowNonImWs.get(win)?.clear();
    }
  });
}

export function setImStatePublisher(fn: () => void) {
  statePublisher = fn;
}

function publishState() {
  statePublisher?.();
}

function gunzipBuffer(bytes: Uint8Array): Uint8Array {
  return gunzipSync(bytes);
}

function findPartitionForWindow(win: BrowserWindow): string | undefined {
  for (const runner of state.runners.values()) {
    if (runner.window === win) return runner.task.partition;
  }
  for (const [partition, loginWin] of state.loginWindows.entries()) {
    if (loginWin === win) return partition;
  }
  return undefined;
}

function mergeGroupsIntoCache(partition: string, groups: DouyinImGroupInfo[]) {
  if (!partition || groups.length === 0) return;
  let map = state.imGroupCache.get(partition);
  if (!map) {
    map = new Map<string, DouyinImGroupInfo>();
    state.imGroupCache.set(partition, map);
  }
  for (const group of groups) {
    map.set(group.conversationId, group);
  }
  while (map.size > DOUYIN_IM_GROUP_CACHE_MAX) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}

export function listDiscoveredImGroups(partition: string): DouyinImGroupInfo[] {
  const map = state.imGroupCache.get(partition);
  if (!map) return [];
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

function resolveTargetGroupId(runner: DouyinRunner): string {
  const explicit = (runner.task.imGroupId || '').trim();
  if (explicit) return explicit;
  const targetName = (runner.task.imGroupName || '').trim();
  if (!targetName) return '';
  const groups = listDiscoveredImGroups(runner.task.partition);
  const exact = groups.find((group) => group.name === targetName);
  return exact?.conversationId || '';
}

function setDiagnostic(
  runner: DouyinRunner,
  params: {
    strategy: DouyinImStrategy;
    level: 'info' | 'warning' | 'error';
    code: DouyinImDiagnosticCode;
    message: string;
    detail?: string;
    suggestedStrategy?: DouyinImStrategy;
    connected?: boolean;
  }
) {
  const prev = runner.imDiagnostic;
  const nextConnected = params.connected ?? runner.imConnected ?? false;
  const unchanged = prev
    && prev.strategy === params.strategy
    && prev.level === params.level
    && prev.code === params.code
    && prev.message === params.message
    && prev.detail === params.detail
    && prev.suggestedStrategy === params.suggestedStrategy
    && runner.imConnected === nextConnected;
  runner.imConnected = nextConnected;
  runner.imDiagnostic = {
    strategy: params.strategy,
    level: params.level,
    code: params.code,
    message: params.message,
    ...(params.detail ? { detail: params.detail } : {}),
    ...(params.suggestedStrategy ? { suggestedStrategy: params.suggestedStrategy } : {}),
    updatedAt: unchanged ? prev.updatedAt : new Date().toISOString()
  };
  if (!unchanged) {
    logDouyin('im diagnostic updated', {
      taskId: runner.taskId,
      strategy: params.strategy,
      level: params.level,
      code: params.code,
      connected: nextConnected
    });
    publishState();
  }
}

function rememberSeenMessageId(runner: DouyinRunner, msgId: string) {
  if (!runner.imSeenMessageIds) runner.imSeenMessageIds = new Set<string>();
  runner.imSeenMessageIds.add(msgId);
  while (runner.imSeenMessageIds.size > DOUYIN_IM_SEEN_MSG_IDS_MAX) {
    const oldest = runner.imSeenMessageIds.values().next().value;
    if (oldest === undefined) break;
    runner.imSeenMessageIds.delete(oldest);
  }
}

function isAllowedDouyinRedirect(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'douyin.com'
      || host.endsWith('.douyin.com')
      || host === 'iesdouyin.com'
      || host.endsWith('.iesdouyin.com');
  } catch {
    return false;
  }
}

async function resolveSingleShortUrl(startUrl: string): Promise<string[]> {
  let currentUrl = startUrl;
  for (let hop = 0; hop < SHORT_URL_MAX_REDIRECTS; hop += 1) {
    if (!isAllowedDouyinRedirect(currentUrl)) return [];
    const direct = extractAwemeIdsFromText(currentUrl).awemeIds;
    if (direct.length > 0) return direct;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SHORT_URL_TIMEOUT_MS);
    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': douyinUserAgent }
      });
      const location = res.headers.get('location') || '';
      if (!location) return [];
      currentUrl = new URL(location, currentUrl).toString();
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
  return extractAwemeIdsFromText(currentUrl).awemeIds;
}

async function resolveDouyinShortUrls(urls: string[]): Promise<string[]> {
  const unique = [...new Set(urls.filter(Boolean))].slice(0, 10);
  if (unique.length === 0) return [];
  const results = await Promise.all(unique.map(resolveSingleShortUrl));
  return [...new Set(results.flat())];
}

type ImEmitItem = {
  serverMessageId: string;
  conversationId: string;
  msgType: number;
  awemeIds: string[];
  shortUrls?: string[];
  author?: string;
  createTimeMs?: number;
};

async function emitImAwemeIds(
  runner: DouyinRunner,
  items: ImEmitItem[],
  source: 'im-ws-proto' | 'im-http-proto' | 'im-dom-fiber'
) {
  if (!runner.running || items.length === 0) return;
  const resolvedItems: Array<{
    serverMessageId: string;
    conversationId: string;
    msgType: number;
    awemeIds: string[];
    author?: string;
    createTimeMs?: number;
  }> = [];
  const allAwemeSet = new Set<string>();

  for (const item of items) {
    const ids = new Set<string>(item.awemeIds);
    if (item.shortUrls && item.shortUrls.length > 0) {
      const expanded = await resolveDouyinShortUrls(item.shortUrls);
      for (const id of expanded) ids.add(id);
    }
    const finalIds = [...ids].filter((id) => /^\d+$/.test(id));
    if (finalIds.length === 0) continue;
    for (const id of finalIds) allAwemeSet.add(id);
    resolvedItems.push({
      serverMessageId: item.serverMessageId,
      conversationId: item.conversationId,
      msgType: item.msgType,
      awemeIds: finalIds,
      ...(item.author ? { author: item.author } : {}),
      ...(item.createTimeMs ? { createTimeMs: item.createTimeMs } : {})
    });
  }

  const awemeIds = [...allAwemeSet];
  if (awemeIds.length === 0) return;
  const changed = checkAndUpdateSeenIds(runner, awemeIds);
  runner.imMatchedCount = (runner.imMatchedCount || 0) + (changed ? awemeIds.length : 0);

  const task = runner.task;
  const groupLabel = task.imGroupName || task.imGroupId || 'IM群聊';
  state.mainWindow?.webContents.send(DouyinIpc.collectsVideoList, {
    taskId: task.id,
    taskClickText: task.clickText,
    taskFavoriteUrl: task.favoriteUrl,
    taskCollectListUrl: `${source}:${groupLabel}`,
    taskRequestUrlFilter: task.imGroupId || task.imGroupName || '',
    url: `${source}://${task.imGroupId || groupLabel}`,
    status: 200,
    body: JSON.stringify({
      source,
      groupId: task.imGroupId || '',
      groupName: task.imGroupName || '',
      awemeIds,
      messages: resolvedItems
    }),
    source,
    receivedAt: new Date().toISOString(),
    awemeIds,
    changed
  });
  publishState();
}

function isImApiUrl(url: string, paths: string[]): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === IM_API_HOST && paths.some((p) => parsed.pathname === p || parsed.pathname.startsWith(p));
  } catch {
    return false;
  }
}

export function initImGroupDirectoryListener() {
  if (groupListenerRegistered) return;
  groupListenerRegistered = true;
  const pendingGroupRequests = new Map<string, { win: BrowserWindow; partition: string }>();

  registerCdpMessageListener((win, method, params) => {
    if (win.isDestroyed()) return;
    if (method === 'Network.webSocketCreated') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const url = typeof params.url === 'string' ? params.url : '';
      if (!requestId) return;
      attachNavResetListener(win);
      if (url.includes(IM_WS_HOST)) {
        getOrCreateWindowImWs(win).set(requestId, url);
        windowNonImWs.get(win)?.delete(requestId);
      } else {
        getOrCreateWindowNonImWs(win).add(requestId);
        windowActiveImWs.get(win)?.delete(requestId);
      }
      return;
    }

    if (method === 'Network.webSocketClosed') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId) return;
      windowActiveImWs.get(win)?.delete(requestId);
      windowNonImWs.get(win)?.delete(requestId);
      return;
    }

    if (method === 'Network.responseReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = params.response && typeof params.response === 'object'
        ? (params.response as { url?: unknown })
        : undefined;
      const url = typeof response?.url === 'string' ? response.url : '';
      if (!requestId || !isImApiUrl(url, IM_GROUP_INFO_PATHS)) return;
      const partition = findPartitionForWindow(win);
      if (!partition) return;
      pendingGroupRequests.set(`${win.id}:${requestId}`, { win, partition });
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId) return;
      const key = `${win.id}:${requestId}`;
      const entry = pendingGroupRequests.get(key);
      if (!entry) return;
      pendingGroupRequests.delete(key);
      if (entry.win.isDestroyed()) return;
      void entry.win.webContents.debugger
        .sendCommand('Network.getResponseBody', { requestId })
        .then((res) => {
          const result = res as { body?: unknown; base64Encoded?: unknown };
          if (typeof result.body !== 'string') return;
          const bytes = result.base64Encoded
            ? Buffer.from(result.body, 'base64')
            : Buffer.from(result.body, 'utf8');
          const groups = decodeDouyinImGroupsFromProto(bytes, gunzipBuffer);
          if (groups.length > 0) {
            mergeGroupsIntoCache(entry.partition, groups);
            logDouyin('im groups discovered', { partition: entry.partition, count: groups.length });
          }
        })
        .catch(() => undefined);
    }
  });
}

function findWindowForPartition(partition: string): BrowserWindow | undefined {
  const loginWin = state.loginWindows.get(partition);
  if (loginWin && !loginWin.isDestroyed()) return loginWin;
  for (const runner of state.runners.values()) {
    if (runner.task.taskKind === 'im-group' && runner.task.partition === partition && runner.window && !runner.window.isDestroyed()) {
      return runner.window;
    }
  }
  return undefined;
}

async function checkLoginRequired(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  try {
    const result = (await win.webContents.executeJavaScript(`(() => {
      const loginButtons = Array.from(document.querySelectorAll('button')).filter((btn) => {
        const text = (btn.textContent || '').trim();
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && text === '登录';
      });
      const bodyText = document.body?.innerText || '';
      const hasLoginDialog = bodyText.includes('登录后免费畅享高清视频') || bodyText.includes('扫码登录');
      return hasLoginDialog || loginButtons.length > 0;
    })()`, true)) as boolean;
    return Boolean(result);
  } catch {
    return false;
  }
}

async function extractGroupsFromDomFiber(win: BrowserWindow): Promise<DouyinImGroupInfo[]> {
  if (win.isDestroyed()) return [];
  try {
    const raw = (await win.webContents.executeJavaScript(`(() => {
      const portal = document.getElementById('im-entry-vmok-popup-portal');
      if (!portal) return [];
      const readFiber = (el) => {
        const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        return fk ? el[fk] : null;
      };
      const seen = new Map();
      const nowIso = new Date().toISOString();
      const nodes = Array.from(portal.querySelectorAll('div, li, span, p'));
      for (const el of nodes) {
        let f = readFiber(el);
        for (let i = 0; i < 6 && f; i += 1) {
          const mp = f.memoizedProps;
          const conv = mp?.conversation || mp?.conv || mp?.curConversation || mp?.item;
          if (conv && (conv.conversationId || conv.conversationShortId) && Number(conv.type) === 2) {
            const cid = String(conv.conversationId || conv.conversationShortId || '').trim();
            const cshort = String(conv.conversationShortId || cid).trim();
            if (!cid || seen.has(cid)) break;
            let name = '';
            if (conv.coreInfo && typeof conv.coreInfo.name === 'string') name = conv.coreInfo.name.trim();
            if (!name && typeof conv.name === 'string') name = conv.name.trim();
            if (!name && typeof conv.displayName === 'string') name = conv.displayName.trim();
            if (!name) {
              const titleEl = el.querySelector?.('p, span');
              const txt = (titleEl?.textContent || el.textContent || '').replace(/\\s+/g, ' ').trim();
              if (txt && txt.length <= 60) name = txt;
            }
            seen.set(cid, {
              conversationId: cid,
              conversationShortId: cshort || cid,
              name: name || cid,
              updatedAt: nowIso
            });
            break;
          }
          f = f.return;
        }
      }
      return Array.from(seen.values());
    })()`, true)) as DouyinImGroupInfo[];
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export async function refreshDiscoveredImGroups(partition: string): Promise<DouyinImGroupInfo[]> {
  initImGroupDirectoryListener();
  let win = findWindowForPartition(partition);
  if (!win) {
    win = openLoginWindow(partition);
  }
  const currentUrl = win.webContents.getURL();
  const prevCount = listDiscoveredImGroups(partition).length;
  // 先发起加载或刷新，避免对尚未加载页面的空 BrowserWindow 同步 await Network.enable 造成阻塞。
  void enableNetworkTracking(win).catch(() => undefined);
  if (!currentUrl.includes('douyin.com')) {
    await win.loadURL(douyinUrl, { userAgent: douyinUserAgent }).catch(() => undefined);
    await wait(2_500);
  }

  if (await checkLoginRequired(win)) {
    throw new Error('当前浏览器身份尚未登录抖音，请先扫码登录');
  }

  // 若已有 HTTP 缓存之外需要主动触发发现：展开消息面板以同时兼容 HTTP get_info_list 与本地 SQLite 缓存。
  if (prevCount === 0 || currentUrl.includes('douyin.com')) {
    await tryClickMessagesEntry(win).catch(() => false);
    await wait(2_000);
    const domGroups = await extractGroupsFromDomFiber(win);
    if (domGroups.length > 0) {
      mergeGroupsIntoCache(partition, domGroups);
      logDouyin('im groups discovered from dom fiber', { partition, count: domGroups.length });
    }
  }

  const startedAt = Date.now();
  const deadline = startedAt + GROUP_REFRESH_WAIT_MS;
  while (Date.now() < deadline) {
    const currentGroups = listDiscoveredImGroups(partition);
    if (currentGroups.length > 0 && (currentGroups.length > prevCount || Date.now() - startedAt > 1_500)) {
      return currentGroups;
    }
    await wait(500);
    if (win.isDestroyed()) break;
    const domRetry = await extractGroupsFromDomFiber(win);
    if (domRetry.length > 0) {
      mergeGroupsIntoCache(partition, domRetry);
      return listDiscoveredImGroups(partition);
    }
    if (await checkLoginRequired(win)) {
      throw new Error('当前浏览器身份尚未登录抖音，请先扫码登录');
    }
  }
  return listDiscoveredImGroups(partition);
}

function parseJsonAuthor(content: string): string | undefined {
  if (!content.startsWith('{')) return undefined;
  try {
    const obj = JSON.parse(content) as Record<string, unknown>;
    const name = obj.content_name || obj.author_name || obj.nickname;
    return typeof name === 'string' && name.trim() ? name.trim() : undefined;
  } catch {
    return undefined;
  }
}

function toImEmitItem(msg: DecodedImMessage): ImEmitItem | undefined {
  const extracted = extractAwemeIdsFromImMessage(msg);
  if (extracted.awemeIds.length === 0 && extracted.shortUrls.length === 0) return undefined;
  return {
    serverMessageId: msg.serverMessageId,
    conversationId: msg.conversationId,
    msgType: msg.msgType,
    awemeIds: extracted.awemeIds,
    ...(extracted.shortUrls.length > 0 ? { shortUrls: extracted.shortUrls } : {}),
    author: parseJsonAuthor(msg.content),
    createTimeMs: msg.createTimeMs || undefined
  };
}

function startImNetworkRunner(runner: DouyinRunner) {
  initImGroupDirectoryListener();
  const win = ensureRunnerWindow(runner);
  runner.imStartedAtMs = Date.now();
  runner.imSeenMessageIds = new Set<string>();
  setDiagnostic(runner, {
    strategy: 'network-proto',
    level: 'info',
    code: 'connecting',
    message: '方案 B 正在连接抖音 IM 网络层（frontier-im / imapi）...',
    connected: false
  });

  if (!ensureWindowDebuggerAttached(win)) {
    setDiagnostic(runner, {
      strategy: 'network-proto',
      level: 'error',
      code: 'cdp_attach_failed',
      message: 'CDP 调试器挂载失败，无法启用方案 B 网络抓包',
      detail: '可能被 F12 DevTools 占用或窗口异常；可关闭 DevTools 后重试，或切换至方案 A。',
      suggestedStrategy: 'dom-fiber',
      connected: false
    });
    return;
  }

  let everConnectedWs = false;
  let lastWsDisconnectedAt = 0;
  let consecutiveProtoErrors = 0;
  const activeWsIds = new Set<string>();
  const wsUrlByRequestId = new Map<string, string>();
  const existingImWs = windowActiveImWs.get(win);
  if (existingImWs && existingImWs.size > 0) {
    for (const [reqId, url] of existingImWs.entries()) {
      wsUrlByRequestId.set(reqId, url);
      activeWsIds.add(reqId);
    }
    everConnectedWs = true;
    setDiagnostic(runner, {
      strategy: 'network-proto',
      level: 'info',
      code: 'ok',
      message: `方案 B 已连接 IM 长连接（${activeWsIds.size} 条活跃连接）`,
      connected: true
    });
  }
  const pendingMsgRequests = new Set<string>();
  const startedAt = Date.now();
  let disposed = false;

  const processMessages = (messages: DecodedImMessage[], source: 'im-ws-proto' | 'im-http-proto') => {
    const targetGroupId = resolveTargetGroupId(runner);
    if (!targetGroupId) return;
    const matched: ImEmitItem[] = [];
    for (const msg of messages) {
      if (!runner.imSeenMessageIds) runner.imSeenMessageIds = new Set<string>();
      const accepted = shouldAcceptImMessage(msg, {
        targetGroupId,
        startedAtMs: (runner.imStartedAtMs || startedAt) - IM_CLOCK_SKEW_GRACE_MS,
        includeHistory: Boolean(runner.task.imIncludeHistory),
        seenMessageIds: runner.imSeenMessageIds
      });
      const item = accepted ? toImEmitItem(msg) : undefined;
      logDouyin('im message evaluated', {
        taskId: runner.taskId,
        source,
        conversationId: msg.conversationId,
        targetGroupId,
        msgType: msg.msgType,
        serverMessageId: msg.serverMessageId,
        accepted,
        awemeCount: item ? item.awemeIds.length + (item.shortUrls?.length || 0) : 0
      });
      if (!accepted) continue;
      rememberSeenMessageId(runner, msg.serverMessageId);
      if (item) matched.push(item);
    }
    if (matched.length > 0) {
      void emitImAwemeIds(runner, matched, source);
    }
  };

  const recordProtoError = (detail: string) => {
    consecutiveProtoErrors += 1;
    if (consecutiveProtoErrors >= PROTO_FAIL_THRESHOLD) {
      setDiagnostic(runner, {
        strategy: 'network-proto',
        level: 'error',
        code: 'proto_decode_failed',
        message: '方案 B Protobuf 协议连续解码失败，可能协议结构已变更',
        detail,
        suggestedStrategy: 'dom-fiber',
        connected: activeWsIds.size > 0
      });
    }
  };

  const offMessage = registerCdpMessageListener((eventWin, method, params) => {
    if (disposed || !runner.running || eventWin !== win || win.isDestroyed()) return;

    if (method === 'Network.webSocketCreated') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const url = typeof params.url === 'string' ? params.url : '';
      if (!requestId || !url.includes(IM_WS_HOST)) return;
      wsUrlByRequestId.set(requestId, url);
      activeWsIds.add(requestId);
      everConnectedWs = true;
      lastWsDisconnectedAt = 0;
      consecutiveProtoErrors = 0;
      setDiagnostic(runner, {
        strategy: 'network-proto',
        level: 'info',
        code: 'ok',
        message: `方案 B 已连接 IM 长连接（${activeWsIds.size} 条活跃连接）`,
        connected: true
      });
      return;
    }

    if (method === 'Network.webSocketClosed') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId) return;
      activeWsIds.delete(requestId);
      wsUrlByRequestId.delete(requestId);
      if (activeWsIds.size === 0 && everConnectedWs) {
        lastWsDisconnectedAt = Date.now();
      }
      return;
    }

    if (method === 'Network.webSocketFrameReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId) return;
      const response = params.response && typeof params.response === 'object'
        ? (params.response as { opcode?: unknown; payloadData?: unknown })
        : undefined;
      if (!response || response.opcode !== 2 || typeof response.payloadData !== 'string') return;
      const knownImWs = wsUrlByRequestId.has(requestId);
      if (!knownImWs && windowNonImWs.get(win)?.has(requestId)) return;
      const bytes = Buffer.from(response.payloadData, 'base64');
      const decoded = decodeDouyinImWsPushFrame(bytes, gunzipBuffer);
      if (!knownImWs) {
        if (!decoded.decodeError && (decoded.cmd === 500 || decoded.messages.length > 0)) {
          const promotedUrl = `wss://${IM_WS_HOST}/ws/v2`;
          wsUrlByRequestId.set(requestId, promotedUrl);
          activeWsIds.add(requestId);
          getOrCreateWindowImWs(win).set(requestId, promotedUrl);
          everConnectedWs = true;
          lastWsDisconnectedAt = 0;
          consecutiveProtoErrors = 0;
          setDiagnostic(runner, {
            strategy: 'network-proto',
            level: 'info',
            code: 'ok',
            message: `方案 B 已连接 IM 长连接（${activeWsIds.size} 条活跃连接）`,
            connected: true
          });
        } else {
          return;
        }
      }
      if (decoded.decodeError) {
        recordProtoError(decoded.decodeError);
        return;
      }
      if (!decoded.isHeartbeat) consecutiveProtoErrors = 0;
      if (decoded.messages.length > 0) {
        processMessages(decoded.messages, 'im-ws-proto');
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = params.response && typeof params.response === 'object'
        ? (params.response as { url?: unknown })
        : undefined;
      const url = typeof response?.url === 'string' ? response.url : '';
      if (!requestId || !isImApiUrl(url, IM_MESSAGE_PATHS)) return;
      pendingMsgRequests.add(requestId);
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (!requestId || !pendingMsgRequests.has(requestId)) return;
      pendingMsgRequests.delete(requestId);
      void win.webContents.debugger
        .sendCommand('Network.getResponseBody', { requestId })
        .then((res) => {
          const result = res as { body?: unknown; base64Encoded?: unknown };
          if (typeof result.body !== 'string') return;
          const bytes = result.base64Encoded
            ? Buffer.from(result.body, 'base64')
            : Buffer.from(result.body, 'utf8');
          const decoded = decodeDouyinImHttpMessages(bytes, gunzipBuffer);
          if (decoded.decodeError) {
            recordProtoError(decoded.decodeError);
            return;
          }
          consecutiveProtoErrors = 0;
          if (decoded.messages.length > 0) {
            processMessages(decoded.messages, 'im-http-proto');
          }
        })
        .catch(() => undefined);
    }
  });

  const runHealthCheck = async () => {
    if (disposed || !runner.running || win.isDestroyed()) return;
    if (await checkLoginRequired(win)) {
      setDiagnostic(runner, {
        strategy: 'network-proto',
        level: 'warning',
        code: 'login_required',
        message: '检测到抖音未登录，请在浏览器窗口完成扫码登录',
        connected: false
      });
      return;
    }
    const now = Date.now();
    if (activeWsIds.size === 0) {
      if (!everConnectedWs && now - startedAt >= WS_CONNECT_TIMEOUT_MS) {
        setDiagnostic(runner, {
          strategy: 'network-proto',
          level: 'error',
          code: 'ws_not_connected',
          message: '超过 20 秒未捕获到 IM 长连接（frontier-im.douyin.com）',
          detail: '可能是抖音网络接口变化或连接被拦截；可刷新页面重试，或切换至方案 A。',
          suggestedStrategy: 'dom-fiber',
          connected: false
        });
        return;
      }
      if (everConnectedWs && lastWsDisconnectedAt > 0 && now - lastWsDisconnectedAt >= WS_CONNECT_TIMEOUT_MS) {
        setDiagnostic(runner, {
          strategy: 'network-proto',
          level: 'error',
          code: 'ws_disconnected',
          message: '抖音 IM 长连接已断开超过 20 秒',
          detail: '可尝试点击「立即刷新」重连，或切换至方案 A。',
          suggestedStrategy: 'dom-fiber',
          connected: false
        });
        return;
      }
    } else if (consecutiveProtoErrors < PROTO_FAIL_THRESHOLD) {
      const targetGroupId = resolveTargetGroupId(runner);
      const cachedGroups = listDiscoveredImGroups(runner.task.partition);
      if (cachedGroups.length > 0 && (!targetGroupId || !cachedGroups.some((g) => g.conversationId === targetGroupId))) {
        setDiagnostic(runner, {
          strategy: 'network-proto',
          level: 'warning',
          code: 'group_not_found',
          message: `已连接 IM，但群列表中未匹配到目标群「${runner.task.imGroupName || runner.task.imGroupId || ''}」`,
          detail: '请点击「读取群列表」确认 conversation_id 是否正确；也可切换至方案 A 核对。',
          suggestedStrategy: 'dom-fiber',
          connected: true
        });
        return;
      }
      setDiagnostic(runner, {
        strategy: 'network-proto',
        level: 'info',
        code: 'ok',
        message: `方案 B 监听中（${activeWsIds.size} 条活跃 IM 连接）`,
        connected: true
      });
    }
  };

  let healthTimer: NodeJS.Timeout | undefined;
  const firstTimer = setTimeout(() => {
    void runHealthCheck();
    healthTimer = setInterval(() => void runHealthCheck(), NETWORK_HEALTH_CHECK_INTERVAL_MS);
  }, NETWORK_HEALTH_FIRST_DELAY_MS);

  const loadTargetPage = async () => {
    try {
      const currentUrl = win.webContents.getURL();
      // 同步触发 Network.enable，不阻塞空窗口首次 loadURL（Electron 34 下对空渲染进程 await Network.enable 可能挂起）。
      const enablePromise = enableNetworkTracking(win).catch(() => undefined);
      if (!currentUrl.includes('douyin.com') || currentUrl.includes('/user/self') || activeWsIds.size === 0) {
        await win.loadURL(douyinUrl, { userAgent: douyinUserAgent });
      }
      await enablePromise;
    } catch (error) {
      if (disposed || !runner.running) return;
      setDiagnostic(runner, {
        strategy: 'network-proto',
        level: 'error',
        code: 'page_error',
        message: '方案 B 加载抖音页面失败',
        detail: error instanceof Error ? error.message : String(error),
        suggestedStrategy: 'dom-fiber',
        connected: false
      });
    }
  };

  runner.imRefresh = async () => {
    if (win.isDestroyed()) return;
    consecutiveProtoErrors = 0;
    void enableNetworkTracking(win).catch(() => undefined);
    await win.loadURL(douyinUrl, { userAgent: douyinUserAgent });
  };

  runner.imCleanup = () => {
    disposed = true;
    clearTimeout(firstTimer);
    if (healthTimer) clearInterval(healthTimer);
    offMessage();
  };

  void loadTargetPage();
}

type DomBootstrapResult = {
  ok: boolean;
  code: DouyinImDiagnosticCode;
  message: string;
  detail?: string;
  initialVideos?: ImEmitItem[];
};

type DomDrainResult = {
  ok: boolean;
  code: DouyinImDiagnosticCode;
  message?: string;
  events: ImEmitItem[];
};

function buildDomBootstrapScript(params: {
  targetGroupId: string;
  targetGroupName: string;
  includeHistory: boolean;
}) {
  return `(() => {
    const cfg = ${JSON.stringify(params)};
    const loginButtons = Array.from(document.querySelectorAll('button')).filter((btn) => {
      const text = (btn.textContent || '').trim();
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && text === '登录';
    });
    const bodyText = document.body?.innerText || '';
    if (bodyText.includes('登录后免费畅享高清视频') || bodyText.includes('扫码登录') || loginButtons.length > 0) {
      return { ok: false, code: 'login_required', message: '检测到抖音未登录，请在浏览器窗口完成扫码登录' };
    }

    const portal = document.getElementById('im-entry-vmok-popup-portal');
    if (!portal) {
      return { ok: false, code: 'portal_not_found', message: '未找到消息面板容器 (#im-entry-vmok-popup-portal)' };
    }

    const readFiber = (el) => {
      const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      return fk ? el[fk] : null;
    };

    const listEl = portal.querySelector('.messageMessageListlist');
    if (!listEl) {
      return { ok: false, code: 'message_list_not_found', message: '未找到消息列表容器 (.messageMessageListlist)' };
    }

    // 校验当前会话是否为目标群
    let activeConvId = '';
    let f = readFiber(listEl);
    for (let i = 0; i < 25 && f; i += 1) {
      const cur = f.memoizedProps?.curConversation || f.memoizedProps?.conversation;
      if (cur && (cur.conversationId || cur.conversationShortId)) {
        activeConvId = String(cur.conversationId || cur.conversationShortId);
        break;
      }
      f = f.return;
    }
    if (cfg.targetGroupId && activeConvId && activeConvId !== cfg.targetGroupId) {
      return { ok: false, code: 'group_not_found', message: '当前会话不是目标群聊', detail: 'active=' + activeConvId };
    }

    const extractFromEl = (box) => {
      const serverIdAttr = box.getAttribute('data-message-server-id') || '';
      let fiber = readFiber(box);
      let msg = null;
      for (let i = 0; i < 12 && fiber; i += 1) {
        const candidate = fiber.memoizedProps?.message;
        if (candidate && (candidate.serverId || candidate.msgId)) {
          msg = candidate;
          break;
        }
        fiber = fiber.return;
      }
      if (!msg) return { serverIdAttr, fiberOk: false };
      let parsed = null;
      try {
        parsed = typeof msg.content === 'string' ? JSON.parse(msg.content) : (msg.parsedContent || null);
      } catch {}
      const awemeIds = [];
      const shortUrls = [];
      const pushId = (val) => {
        const s = typeof val === 'number' ? String(val) : typeof val === 'string' ? val.trim() : '';
        if (/^\\d+$/.test(s) && !awemeIds.includes(s)) awemeIds.push(s);
      };
      if (parsed && typeof parsed === 'object') {
        pushId(parsed.itemId);
        pushId(parsed.aweme_id);
        pushId(parsed.awemeId);
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        if (text) {
          const directRe = /https?:\\/\\/(?:www\\.|m\\.)?douyin\\.com\\/(?:video|note)\\/(\\d+)/gi;
          let m;
          while ((m = directRe.exec(text)) !== null) pushId(m[1]);
          const shortRe = /https?:\\/\\/v\\.douyin\\.com\\/[A-Za-z0-9_-]+\\/?/gi;
          while ((m = shortRe.exec(text)) !== null) shortUrls.push(m[0]);
        }
      }
      return {
        fiberOk: true,
        serverMessageId: String(msg.serverId || msg.msgId || serverIdAttr),
        conversationId: String(msg.conversationId || msg.conversationShortId || ''),
        msgType: Number(msg.msgType ?? msg.type ?? 0),
        awemeIds,
        shortUrls,
        author: parsed && typeof parsed.content_name === 'string' ? parsed.content_name : undefined
      };
    };

    const existing = Array.from(listEl.querySelectorAll('[data-message-server-id]'));
    const extracted = existing.map(extractFromEl);
    if (existing.length > 0 && !extracted.some((item) => item.fiberOk)) {
      return { ok: false, code: 'fiber_unavailable', message: '消息节点存在但无法读取 React Fiber message 对象' };
    }

    if (window.__dogebotImDomMonitor?.observer) {
      window.__dogebotImDomMonitor.observer.disconnect();
    }
    const seen = new Set();
    const initialVideos = [];
    for (const item of extracted) {
      if (!item.fiberOk || !item.serverMessageId) continue;
      seen.add(item.serverMessageId);
      if (cfg.includeHistory && (item.awemeIds.length > 0 || item.shortUrls.length > 0)) {
        initialVideos.push({
          serverMessageId: item.serverMessageId,
          conversationId: item.conversationId,
          msgType: item.msgType,
          awemeIds: item.awemeIds,
          shortUrls: item.shortUrls,
          author: item.author
        });
      }
    }

    const pending = [];
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (!node || node.nodeType !== 1) continue;
          const targets = node.matches?.('[data-message-server-id]')
            ? [node]
            : Array.from(node.querySelectorAll?.('[data-message-server-id]') || []);
          for (const el of targets) {
            const item = extractFromEl(el);
            if (!item.fiberOk || !item.serverMessageId || seen.has(item.serverMessageId)) continue;
            seen.add(item.serverMessageId);
            if (cfg.targetGroupId && item.conversationId && item.conversationId !== cfg.targetGroupId) continue;
            if (item.awemeIds.length > 0 || item.shortUrls.length > 0) {
              pending.push({
                serverMessageId: item.serverMessageId,
                conversationId: item.conversationId,
                msgType: item.msgType,
                awemeIds: item.awemeIds,
                shortUrls: item.shortUrls,
                author: item.author
              });
            }
          }
        }
      }
    });
    observer.observe(listEl, { childList: true, subtree: true });
    window.__dogebotImDomMonitor = {
      observer,
      listEl,
      targetGroupId: cfg.targetGroupId,
      drain: () => {
        if (!document.body.contains(listEl)) {
          return { ok: false, code: 'observer_lost', message: '消息列表 DOM 节点已卸载或切换', events: [] };
        }
        const events = pending.splice(0, pending.length);
        return { ok: true, code: 'ok', events };
      }
    };

    return { ok: true, code: 'ok', message: '已挂载 DOM + React Fiber 监听', initialVideos };
  })()`;
}

async function isImPortalExpanded(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  try {
    return Boolean(await win.webContents.executeJavaScript(`(() => {
      const portal = document.getElementById('im-entry-vmok-popup-portal');
      if (!portal) return false;
      return Boolean(portal.querySelector('.messageMessageListlist')) || (portal.innerText || '').trim().length > 10;
    })()`, true));
  } catch {
    return false;
  }
}

async function tryClickMessagesEntry(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  if (await isImPortalExpanded(win)) return true;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const point = (await win.webContents.executeJavaScript(`(() => {
      const portal = document.getElementById('im-entry-vmok-popup-portal');
      if (portal && (portal.querySelector('.messageMessageListlist') || (portal.innerText || '').trim().length > 10)) {
        return { alreadyOpen: true };
      }
      const candidates = Array.from(document.querySelectorAll('header *, [data-e2e*="message"], li, div, span, p, a')).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.top > 120) return false;
        const t = (el.textContent || '').replace(/\\s+/g, '').trim();
        return t === '消息' || /^消息\\d*$/.test(t);
      });
      const best = candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      })[0];
      if (!best) return null;
      const r = best.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`, true)) as { alreadyOpen?: boolean; x?: number; y?: number } | null;

    if (!point) return false;
    if (point.alreadyOpen) return true;
    if (typeof point.x !== 'number' || typeof point.y !== 'number') return false;
    win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await wait(1_500);
    if (await isImPortalExpanded(win)) return true;
  }
  return await isImPortalExpanded(win);
}

async function tryClickTargetGroup(win: BrowserWindow, targetGroupId: string, targetGroupName: string): Promise<boolean> {
  if (win.isDestroyed()) return false;
  const point = (await win.webContents.executeJavaScript(`(() => {
    const portal = document.getElementById('im-entry-vmok-popup-portal');
    if (!portal) return null;
    const targetId = ${JSON.stringify(targetGroupId)};
    const targetName = ${JSON.stringify(targetGroupName)};

    const readFiber = (el) => {
      const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      return fk ? el[fk] : null;
    };

    const listEl = portal.querySelector('.messageMessageListlist');
    if (listEl) {
      let f = readFiber(listEl);
      for (let i = 0; i < 25 && f; i += 1) {
        const cur = f.memoizedProps?.curConversation || f.memoizedProps?.conversation;
        if (cur && targetId && String(cur.conversationId || cur.conversationShortId) === targetId) {
          return { alreadyInGroup: true };
        }
        f = f.return;
      }
    }

    const candidates = Array.from(portal.querySelectorAll('div, span, p')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.height < 120;
    });

    if (targetId) {
      for (const el of candidates) {
        let f = readFiber(el);
        for (let i = 0; i < 6 && f; i += 1) {
          const conv = f.memoizedProps?.conversation || f.memoizedProps?.conv || f.memoizedProps?.item;
          if (conv && String(conv.conversationId || conv.conversationShortId || '') === targetId) {
            el.scrollIntoView({ block: 'center' });
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          }
          f = f.return;
        }
      }
    }

    if (targetName) {
      const byName = candidates.filter((el) => el.children.length === 0 && (el.textContent || '').trim() === targetName);
      if (byName.length > 0) {
        const el = byName[0];
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
    }
    return null;
  })()`, true)) as { alreadyInGroup?: boolean; x?: number; y?: number } | null;

  if (!point) return false;
  if (point.alreadyInGroup) return true;
  if (typeof point.x !== 'number' || typeof point.y !== 'number') return false;
  win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
  win.webContents.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  return true;
}

function startImDomFiberRunner(runner: DouyinRunner) {
  initImGroupDirectoryListener();
  const win = ensureRunnerWindow(runner);
  runner.imStartedAtMs = Date.now();
  runner.imSeenMessageIds = new Set<string>();
  let disposed = false;
  let drainTimer: NodeJS.Timeout | undefined;
  let bootstrapping = false;
  let rebootstrapTried = false;

  setDiagnostic(runner, {
    strategy: 'dom-fiber',
    level: 'info',
    code: 'connecting',
    message: '方案 A 正在打开消息面板并定位目标群聊...',
    connected: false
  });

  const handleFailure = (code: DouyinImDiagnosticCode, message: string, detail?: string) => {
    const suggestB = code !== 'login_required';
    if (suggestB && runner.task.showOnClickFailure && !win.isDestroyed()) {
      showDouyinWindowNow(win);
    }
    setDiagnostic(runner, {
      strategy: 'dom-fiber',
      level: code === 'login_required' ? 'warning' : 'error',
      code,
      message,
      detail,
      ...(suggestB ? { suggestedStrategy: 'network-proto' } : {}),
      connected: false
    });
  };

  const bootstrap = async (reloadFirst: boolean) => {
    if (disposed || !runner.running || win.isDestroyed() || bootstrapping) return;
    bootstrapping = true;
    try {
      const currentUrl = win.webContents.getURL();
      if (reloadFirst || !currentUrl.includes('douyin.com')) {
        await win.loadURL(runner.task.favoriteUrl || douyinUrl, { userAgent: douyinUserAgent });
        await wait(3_500);
      }
      if (disposed || !runner.running || win.isDestroyed()) return;

      if (await checkLoginRequired(win)) {
        handleFailure('login_required', '检测到抖音未登录，请在浏览器窗口完成扫码登录');
        return;
      }

      const opened = await tryClickMessagesEntry(win);
      if (!opened) {
        handleFailure('portal_not_found', '方案 A 未找到顶部「消息」入口，无法打开群聊面板', '可切换至方案 B（不依赖打开消息面板）。');
        return;
      }
      await wait(2_000);
      if (disposed || !runner.running || win.isDestroyed()) return;

      const targetGroupId = resolveTargetGroupId(runner);
      const targetGroupName = (runner.task.imGroupName || '').trim();
      const entered = await tryClickTargetGroup(win, targetGroupId, targetGroupName);
      if (!entered) {
        handleFailure(
          'group_not_found',
          `方案 A 未在消息列表中找到目标群「${targetGroupName || targetGroupId}」`,
          '请确认群名或 conversation_id 是否在当前消息列表中，或切换至方案 B。'
        );
        return;
      }
      await wait(2_500);
      if (disposed || !runner.running || win.isDestroyed()) return;

      const result = (await win.webContents.executeJavaScript(
        buildDomBootstrapScript({
          targetGroupId,
          targetGroupName,
          includeHistory: Boolean(runner.task.imIncludeHistory)
        }),
        true
      )) as DomBootstrapResult;

      if (!result.ok) {
        handleFailure(result.code, result.message, result.detail || '可切换至方案 B（协议解码）并重启。');
        return;
      }

      rebootstrapTried = false;
      setDiagnostic(runner, {
        strategy: 'dom-fiber',
        level: 'info',
        code: 'ok',
        message: '方案 A 监听中（DOM MutationObserver + React Fiber）',
        connected: true
      });
      if (Array.isArray(result.initialVideos) && result.initialVideos.length > 0) {
        void emitImAwemeIds(runner, result.initialVideos, 'im-dom-fiber');
      }
    } catch (error) {
      if (disposed || !runner.running) return;
      handleFailure(
        'page_error',
        '方案 A 初始化失败',
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      bootstrapping = false;
    }
  };

  const drainTick = async () => {
    if (disposed || !runner.running || win.isDestroyed() || bootstrapping) return;
    try {
      const drained = (await win.webContents.executeJavaScript(
        `window.__dogebotImDomMonitor ? window.__dogebotImDomMonitor.drain() : { ok: false, code: 'observer_lost', message: 'DOM 监听尚未挂载', events: [] }`,
        true
      )) as DomDrainResult;
      if (!drained.ok) {
        if (!rebootstrapTried) {
          rebootstrapTried = true;
          await bootstrap(false);
          return;
        }
        handleFailure(drained.code, drained.message || '方案 A 监听中断', '可点击「立即刷新」重连，或切换至方案 B。');
        return;
      }
      if (Array.isArray(drained.events) && drained.events.length > 0) {
        void emitImAwemeIds(runner, drained.events, 'im-dom-fiber');
      }
    } catch (error) {
      if (disposed || !runner.running) return;
      handleFailure(
        'observer_lost',
        '方案 A 轮询页面状态失败',
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  runner.imRefresh = async () => {
    rebootstrapTried = false;
    await bootstrap(true);
  };

  runner.imCleanup = () => {
    disposed = true;
    if (drainTimer) clearInterval(drainTimer);
    if (!win.isDestroyed()) {
      void win.webContents.executeJavaScript(
        `if (window.__dogebotImDomMonitor?.observer) { window.__dogebotImDomMonitor.observer.disconnect(); delete window.__dogebotImDomMonitor; }`,
        true
      ).catch(() => undefined);
    }
  };

  void bootstrap(false).then(() => {
    if (!disposed && runner.running) {
      drainTimer = setInterval(() => void drainTick(), DOM_DRAIN_INTERVAL_MS);
    }
  });
}

export function startImTask(runner: DouyinRunner) {
  stopImRunner(runner);
  const strategy: DouyinImStrategy = runner.task.imStrategy === 'dom-fiber' ? 'dom-fiber' : 'network-proto';
  if (strategy === 'dom-fiber') {
    startImDomFiberRunner(runner);
    return;
  }
  startImNetworkRunner(runner);
}

export function stopImRunner(runner: DouyinRunner) {
  if (runner.imCleanup) {
    try {
      runner.imCleanup();
    } catch {
      // ignore cleanup error
    }
    runner.imCleanup = undefined;
  }
  runner.imRefresh = undefined;
  runner.imConnected = false;
}

export async function refreshImRunner(runner: DouyinRunner) {
  if (runner.imRefresh) {
    await runner.imRefresh();
    return;
  }
  startImTask(runner);
}
