import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { BrowserWindow } from 'electron';
import { DebugCaptureStore, type DebugCaptureStartOptions, type DebugWsDirection } from '../../shared/debug-capture.js';
import { readGroupPayloads } from '../../shared/debug-im.js';
import { logDouyin } from '../log.js';
import { isAllowedNavigationUrl } from '../navigation.js';
import { chromeVersion, douyinPartition, douyinUserAgent } from '../douyin/constants.js';
import {
  enableNetworkTracking,
  ensureWindowDebuggerAttached,
  registerCdpAttachedListener,
  registerCdpMessageListener
} from '../douyin/debugger.js';
import { listDiscoveredAccountSources, refreshDiscoveredAccountSources } from '../douyin/account-sources.js';
import { listDiscoveredImGroups, refreshDiscoveredImGroups } from '../douyin/im-monitor.js';
import { collectTasksState, startTask, stopTask } from '../douyin/monitor.js';
import { state } from '../douyin/state.js';
import { normalizeDouyinTask } from '../douyin/tasks.js';
import { openLoginWindow } from '../douyin/window.js';

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

type WindowMeta = {
  id: number;
  webContentsId: number;
  role: 'main' | 'douyin-login' | 'douyin-runner' | 'other';
  taskId?: string;
  partition?: string;
  title: string;
  url: string;
  visible: boolean;
  focused: boolean;
  debuggerAttached: boolean;
};

type CdpNetworkRequest = {
  url?: unknown;
  method?: unknown;
  headers?: unknown;
  postData?: unknown;
};

type CdpNetworkResponse = {
  url?: unknown;
  status?: unknown;
  mimeType?: unknown;
  headers?: unknown;
};

type CdpWsResponse = {
  opcode?: unknown;
  payloadData?: unknown;
};

const store = new DebugCaptureStore();
let debugServer: Server | undefined;
let debugPort = 0;
let debugToken = '';
let offCdpMessage: (() => void) | undefined;
let offCdpAttached: (() => void) | undefined;

function parsePort(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return undefined;
  return value;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    result[key] = typeof raw === 'string' ? raw : String(raw ?? '');
  }
  return result;
}

function getWindowMeta(win: BrowserWindow): WindowMeta {
  let role: WindowMeta['role'] = 'other';
  let taskId: string | undefined;
  let partition: string | undefined;

  if (state.mainWindow === win) {
    role = 'main';
  } else {
    for (const [part, loginWin] of state.loginWindows.entries()) {
      if (loginWin === win) {
        role = 'douyin-login';
        partition = part;
        break;
      }
    }
    if (role === 'other') {
      for (const runner of state.runners.values()) {
        if (runner.window === win) {
          role = 'douyin-runner';
          taskId = runner.taskId;
          partition = runner.task.partition;
          break;
        }
      }
    }
  }

  return {
    id: win.id,
    webContentsId: win.webContents.id,
    role,
    ...(taskId ? { taskId } : {}),
    ...(partition ? { partition } : {}),
    title: win.getTitle(),
    url: win.webContents.getURL(),
    visible: win.isVisible() && !win.isMinimized(),
    focused: win.isFocused(),
    debuggerAttached: win.webContents.debugger.isAttached()
  };
}

function findWindowById(rawId: string): BrowserWindow | undefined {
  if (!/^\d+$/.test(rawId)) return undefined;
  const id = Number(rawId);
  return BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.id === id);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {});
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function checkAuth(req: IncomingMessage): boolean {
  if (!debugToken) return true;
  const headerToken = req.headers['x-debug-token'];
  if (typeof headerToken === 'string' && headerToken === debugToken) return true;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7) === debugToken) return true;
  return false;
}

function parseOptionalInt(value: string | null): number | undefined {
  if (!value || !value.trim()) return undefined;
  const num = Number(value);
  return Number.isInteger(num) ? num : undefined;
}

function parseOptionalBool(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return undefined;
}

async function handleCdpMessage(win: BrowserWindow, method: string, params: Record<string, unknown>) {
  if (!store.isActive() || win.isDestroyed()) return;
  const windowId = win.id;
  if (!store.shouldCaptureWindow(windowId)) return;

  if (method === 'Network.requestWillBeSent') {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const request = params.request && typeof params.request === 'object'
      ? (params.request as CdpNetworkRequest)
      : undefined;
    const url = typeof request?.url === 'string' ? request.url : '';
    if (!requestId || !url) return;
    store.recordRequestWillBeSent({
      windowId,
      requestId,
      url,
      method: typeof request?.method === 'string' ? request.method : 'GET',
      resourceType: typeof params.type === 'string' ? params.type : 'Other',
      requestHeaders: toStringRecord(request?.headers),
      postData: typeof request?.postData === 'string' ? request.postData : undefined
    });
    return;
  }

  if (method === 'Network.responseReceived') {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const response = params.response && typeof params.response === 'object'
      ? (params.response as CdpNetworkResponse)
      : undefined;
    if (!requestId || !response) return;
    store.recordResponseReceived({
      windowId,
      requestId,
      url: typeof response.url === 'string' ? response.url : undefined,
      status: typeof response.status === 'number' ? response.status : 0,
      mimeType: typeof response.mimeType === 'string' ? response.mimeType : undefined,
      resourceType: typeof params.type === 'string' ? params.type : undefined,
      responseHeaders: toStringRecord(response.headers)
    });
    return;
  }

  if (method === 'Network.loadingFinished') {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!requestId) return;
    const record = store.getHttpRecord(windowId, requestId);
    if (!record) return;
    if (!store.shouldFetchBody(record.resourceType, record.url)) return;
    try {
      const result = (await win.webContents.debugger.sendCommand('Network.getResponseBody', {
        requestId
      })) as { body?: unknown; base64Encoded?: unknown };
      if (typeof result.body === 'string') {
        store.recordResponseBody({
          windowId,
          requestId,
          body: result.body,
          base64Encoded: Boolean(result.base64Encoded)
        });
      }
    } catch {
      // 响应体可能已被浏览器回收或无正文，静默忽略
    }
    return;
  }

  if (method === 'Network.loadingFailed') {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!requestId) return;
    store.recordLoadingFailed({
      windowId,
      requestId,
      errorText: typeof params.errorText === 'string' ? params.errorText : 'loadingFailed'
    });
    return;
  }

  if (method === 'Network.webSocketCreated') {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const url = typeof params.url === 'string' ? params.url : '';
    if (!requestId || !url) return;
    store.recordWsCreated({ windowId, requestId, url });
    return;
  }

  if (method === 'Network.webSocketFrameReceived' || method === 'Network.webSocketFrameSent') {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const response = params.response && typeof params.response === 'object'
      ? (params.response as CdpWsResponse)
      : undefined;
    if (!requestId || !response || typeof response.payloadData !== 'string') return;
    const direction: DebugWsDirection = method === 'Network.webSocketFrameReceived' ? 'received' : 'sent';
    const opcode = typeof response.opcode === 'number' ? response.opcode : 1;
    const frame = store.recordWsFrame({
      windowId,
      requestId,
      direction,
      opcode,
      payloadData: response.payloadData
    });
    if (frame?.wsUrl) {
      try {
        for (const record of readGroupPayloads(frame, gunzipSync)) {
          logDouyin('im group payload', JSON.stringify(record));
        }
      } catch (error) {
        logDouyin('im group payload decode failed', {
          seq: frame.seq,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return;
  }

  if (method === 'Network.webSocketClosed') {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!requestId) return;
    store.recordWsClosed({ windowId, requestId });
  }
}

async function enableNetworkForTargetWindows(windowIds?: number[]): Promise<number[]> {
  const idSet = windowIds && windowIds.length > 0 ? new Set(windowIds) : undefined;
  const enabled: number[] = [];
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    if (idSet && !idSet.has(win.id)) continue;
    try {
      await enableNetworkTracking(win);
      enabled.push(win.id);
    } catch (error) {
      logDouyin('debug enableNetworkTracking failed', {
        windowId: win.id,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return enabled;
}

function buildDomQueryScript(params: {
  selector: string;
  textIncludes: string;
  limit: number;
  includeRect: boolean;
  includeAttributes: boolean;
  includeReactKeys: boolean;
}): string {
  return `(() => {
    const cfg = ${JSON.stringify(params)};
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(cfg.selector || '*'));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const items = [];
    for (const el of nodes) {
      if (items.length >= cfg.limit) break;
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (cfg.textIncludes && !text.includes(cfg.textIncludes)) continue;
      const item = {
        tag: el.tagName.toLowerCase(),
        id: el.id || '',
        className: typeof el.className === 'string' ? el.className.slice(0, 200) : '',
        text: text.slice(0, 240)
      };
      if (cfg.includeRect) {
        const r = el.getBoundingClientRect();
        item.rect = {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height)
        };
      }
      if (cfg.includeAttributes && el.attributes) {
        const attrs = {};
        for (const attr of el.attributes) {
          if (attr.name === 'class' || attr.name === 'id') continue;
          attrs[attr.name] = String(attr.value || '').slice(0, 300);
        }
        item.attrs = attrs;
      }
      if (cfg.includeReactKeys) {
        const reactKeys = Object.keys(el).filter((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$') || k.startsWith('__reactInternalInstance$'));
        item.reactKeys = reactKeys;
        const propsKey = reactKeys.find((k) => k.startsWith('__reactProps$'));
        if (propsKey && el[propsKey] && typeof el[propsKey] === 'object') {
          const propsObj = el[propsKey];
          const summary = {};
          for (const pk of Object.keys(propsObj).slice(0, 20)) {
            const val = propsObj[pk];
            if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
              summary[pk] = typeof val === 'string' ? val.slice(0, 120) : val;
            } else if (typeof val === 'function') {
              summary[pk] = '[Function]';
            } else if (Array.isArray(val)) {
              summary[pk] = '[Array(' + val.length + ')]';
            } else if (val && typeof val === 'object') {
              summary[pk] = '[Object keys=' + Object.keys(val).slice(0, 8).join(',') + ']';
            }
          }
          item.reactPropsSummary = summary;
        }
      }
      items.push(item);
    }
    return { ok: true, totalMatched: items.length, items };
  })()`;
}

function buildDomSnapshotScript(params: {
  selector: string;
  maxDepth: number;
  maxChildren: number;
  maxTextLen: number;
}): string {
  return `(() => {
    const cfg = ${JSON.stringify(params)};
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'DEFS', 'SYMBOL']);
    let root = document.body;
    if (cfg.selector) {
      try {
        root = document.querySelector(cfg.selector);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (!root) return { ok: false, error: 'Root element not found' };
    const snap = (el, depth) => {
      if (!el || el.nodeType !== 1) return null;
      if (skipTags.has(el.tagName)) return null;
      const node = {
        tag: el.tagName.toLowerCase()
      };
      if (el.id) node.id = el.id;
      const cls = typeof el.className === 'string' ? el.className.trim() : '';
      if (cls) node.cls = cls.slice(0, 120);
      const href = el.getAttribute && el.getAttribute('href');
      if (href) node.href = href.slice(0, 200);
      const role = el.getAttribute && el.getAttribute('role');
      if (role) node.role = role;
      const dataE2e = el.getAttribute && el.getAttribute('data-e2e');
      if (dataE2e) node.dataE2e = dataE2e;
      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => (n.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' ')
        .slice(0, cfg.maxTextLen);
      if (directText) node.text = directText;
      if (depth < cfg.maxDepth && el.children && el.children.length > 0) {
        const children = [];
        let skipped = 0;
        for (const child of el.children) {
          if (children.length >= cfg.maxChildren) {
            skipped += 1;
            continue;
          }
          const c = snap(child, depth + 1);
          if (c) children.push(c);
        }
        if (children.length > 0) node.children = children;
        if (skipped > 0) node.truncatedChildren = skipped;
      } else if (el.children && el.children.length > 0) {
        node.childCount = el.children.length;
      }
      return node;
    };
    return { ok: true, url: location.href, tree: snap(root, 0) };
  })()`;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  if (!checkAuth(req)) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    return;
  }

  const rawUrl = req.url || '/';
  const parsed = new URL(rawUrl, `http://127.0.0.1:${debugPort}`);
  const path = parsed.pathname;
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (method === 'GET' && path === '/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        port: debugPort,
        electronVersion: process.versions.electron,
        chromeVersion,
        windowsCount: BrowserWindow.getAllWindows().length,
        capture: store.getStatus()
      });
      return;
    }

    if (method === 'GET' && path === '/windows') {
      const windows = BrowserWindow.getAllWindows()
        .filter((win) => !win.isDestroyed())
        .map(getWindowMeta);
      sendJson(res, 200, { ok: true, windows });
      return;
    }

    if (method === 'POST' && path === '/windows/open-douyin') {
      const body = await readJsonBody(req);
      const partition = typeof body.partition === 'string' && body.partition.trim()
        ? body.partition.trim()
        : douyinPartition;
      const win = openLoginWindow(partition);
      if (body.hidden === true) win.hide();
      const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
      if (targetUrl) {
        if (!isAllowedNavigationUrl(targetUrl)) {
          sendJson(res, 400, { ok: false, error: 'Disallowed URL' });
          return;
        }
        await win.loadURL(targetUrl, { userAgent: douyinUserAgent });
      }
      if (store.isActive()) {
        await enableNetworkTracking(win).catch(() => undefined);
      }
      sendJson(res, 200, { ok: true, window: getWindowMeta(win) });
      return;
    }

    const winActionMatch = path.match(/^\/windows\/(\d+)\/(.+)$/);
    if (winActionMatch) {
      const win = findWindowById(winActionMatch[1]);
      if (!win) {
        sendJson(res, 404, { ok: false, error: 'Window not found' });
        return;
      }
      const action = winActionMatch[2];

      if (method === 'POST' && action === 'navigate') {
        const body = await readJsonBody(req);
        const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
        if (!targetUrl || !isAllowedNavigationUrl(targetUrl)) {
          sendJson(res, 400, { ok: false, error: 'Invalid or disallowed url' });
          return;
        }
        await win.loadURL(targetUrl, { userAgent: douyinUserAgent });
        sendJson(res, 200, { ok: true, window: getWindowMeta(win) });
        return;
      }

      if (method === 'POST' && action === 'eval') {
        const body = await readJsonBody(req);
        const expression = typeof body.expression === 'string' ? body.expression : '';
        if (!expression) {
          sendJson(res, 400, { ok: false, error: 'expression is required' });
          return;
        }
        try {
          const value = await win.webContents.executeJavaScript(expression, true);
          sendJson(res, 200, { ok: true, value });
        } catch (error) {
          sendJson(res, 200, {
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }

      if (method === 'POST' && action === 'dom/query') {
        const body = await readJsonBody(req);
        const script = buildDomQueryScript({
          selector: typeof body.selector === 'string' ? body.selector : '*',
          textIncludes: typeof body.textIncludes === 'string' ? body.textIncludes : '',
          limit: typeof body.limit === 'number' && body.limit > 0 ? Math.min(Math.floor(body.limit), 200) : 20,
          includeRect: body.includeRect !== false,
          includeAttributes: body.includeAttributes !== false,
          includeReactKeys: Boolean(body.includeReactKeys)
        });
        const result = await win.webContents.executeJavaScript(script, true);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && action === 'dom/snapshot') {
        const body = await readJsonBody(req);
        const script = buildDomSnapshotScript({
          selector: typeof body.selector === 'string' ? body.selector : '',
          maxDepth: typeof body.maxDepth === 'number' && body.maxDepth >= 0 ? Math.min(Math.floor(body.maxDepth), 12) : 5,
          maxChildren: typeof body.maxChildren === 'number' && body.maxChildren > 0 ? Math.min(Math.floor(body.maxChildren), 100) : 25,
          maxTextLen: typeof body.maxTextLen === 'number' && body.maxTextLen > 0 ? Math.min(Math.floor(body.maxTextLen), 500) : 80
        });
        const result = await win.webContents.executeJavaScript(script, true);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && action === 'click') {
        const body = await readJsonBody(req);
        let x = typeof body.x === 'number' ? body.x : undefined;
        let y = typeof body.y === 'number' ? body.y : undefined;
        let matchedText = '';
        if (x === undefined || y === undefined) {
          const selector = typeof body.selector === 'string' ? body.selector : '*';
          const textIncludes = typeof body.textIncludes === 'string' ? body.textIncludes : '';
          const findResult = (await win.webContents.executeJavaScript(`(() => {
            const selector = ${JSON.stringify(selector)};
            const textIncludes = ${JSON.stringify(textIncludes)};
            const els = Array.from(document.querySelectorAll(selector));
            const target = els.find((el) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              if (!textIncludes) return true;
              return (el.textContent || '').includes(textIncludes);
            });
            if (!target) return { found: false };
            target.scrollIntoView({ block: 'center', inline: 'center' });
            const r = target.getBoundingClientRect();
            return {
              found: true,
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              text: (target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120)
            };
          })()`, true)) as { found?: boolean; x?: number; y?: number; text?: string };
          if (!findResult.found || typeof findResult.x !== 'number' || typeof findResult.y !== 'number') {
            sendJson(res, 404, { ok: false, error: 'Element not found' });
            return;
          }
          x = findResult.x;
          y = findResult.y;
          matchedText = findResult.text || '';
        }
        const clickCount = body.doubleClick === true ? 2 : 1;
        win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
        win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount });
        win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount });
        sendJson(res, 200, { ok: true, x, y, clickCount, text: matchedText });
        return;
      }

      if (method === 'POST' && action === 'type') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        await win.webContents.insertText(text);
        sendJson(res, 200, { ok: true, length: text.length });
        return;
      }

      if (method === 'GET' && action === 'screenshot') {
        const image = await win.webContents.capturePage();
        const png = image.toPNG();
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(png.length),
          'Cache-Control': 'no-store'
        });
        res.end(png);
        return;
      }

      if (method === 'POST' && action === 'cdp') {
        const body = await readJsonBody(req);
        const cdpMethod = typeof body.method === 'string' ? body.method : '';
        if (!cdpMethod) {
          sendJson(res, 400, { ok: false, error: 'method is required' });
          return;
        }
        if (!ensureWindowDebuggerAttached(win)) {
          sendJson(res, 500, { ok: false, error: 'Failed to attach debugger' });
          return;
        }
        const cdpParams = body.params && typeof body.params === 'object'
          ? (body.params as Record<string, unknown>)
          : undefined;
        const result = await win.webContents.debugger.sendCommand(cdpMethod, cdpParams);
        sendJson(res, 200, { ok: true, result });
        return;
      }
    }

    if (method === 'POST' && path === '/capture/start') {
      const body = await readJsonBody(req);
      const options: DebugCaptureStartOptions = {
        windowIds: Array.isArray(body.windowIds)
          ? body.windowIds.filter((item): item is number => typeof item === 'number' && Number.isInteger(item))
          : undefined,
        urlFilter: typeof body.urlFilter === 'string' ? body.urlFilter : undefined,
        captureResponseBodies: typeof body.captureResponseBodies === 'boolean' ? body.captureResponseBodies : undefined,
        maxBodyBytes: typeof body.maxBodyBytes === 'number' ? body.maxBodyBytes : undefined
      };
      store.start(options);
      const enabledWindowIds = await enableNetworkForTargetWindows(options.windowIds);
      sendJson(res, 200, { ok: true, enabledWindowIds, capture: store.getStatus() });
      return;
    }

    if (method === 'POST' && path === '/capture/stop') {
      store.stop();
      sendJson(res, 200, { ok: true, capture: store.getStatus() });
      return;
    }

    if (method === 'POST' && path === '/capture/clear') {
      store.clear();
      sendJson(res, 200, { ok: true, capture: store.getStatus() });
      return;
    }

    if (method === 'GET' && path === '/capture/status') {
      sendJson(res, 200, { ok: true, capture: store.getStatus() });
      return;
    }

    if (method === 'GET' && path === '/capture/http') {
      const items = store.listHttp({
        windowId: parseOptionalInt(parsed.searchParams.get('windowId')),
        urlContains: parsed.searchParams.get('urlContains') || undefined,
        method: parsed.searchParams.get('method') || undefined,
        status: parseOptionalInt(parsed.searchParams.get('status')),
        resourceType: parsed.searchParams.get('resourceType') || undefined,
        limit: parseOptionalInt(parsed.searchParams.get('limit')),
        includeBody: parseOptionalBool(parsed.searchParams.get('includeBody'))
      });
      sendJson(res, 200, { ok: true, count: items.length, items });
      return;
    }

    const httpDetailMatch = path.match(/^\/capture\/http\/([^/]+)$/);
    if (method === 'GET' && httpDetailMatch) {
      const requestId = decodeURIComponent(httpDetailMatch[1]);
      const item = store.getHttp(requestId);
      if (!item) {
        sendJson(res, 404, { ok: false, error: 'HTTP record not found' });
        return;
      }
      sendJson(res, 200, { ok: true, item });
      return;
    }

    if (method === 'GET' && path === '/capture/ws') {
      const connections = store.listWsConnections(parseOptionalInt(parsed.searchParams.get('windowId')));
      sendJson(res, 200, { ok: true, count: connections.length, connections });
      return;
    }

    if (method === 'GET' && path === '/capture/ws/frames') {
      const dirRaw = parsed.searchParams.get('direction');
      const direction: DebugWsDirection | undefined = dirRaw === 'received' || dirRaw === 'sent' ? dirRaw : undefined;
      const items = store.listWsFrames({
        windowId: parseOptionalInt(parsed.searchParams.get('windowId')),
        requestId: parsed.searchParams.get('requestId') || undefined,
        urlContains: parsed.searchParams.get('urlContains') || undefined,
        direction,
        opcode: parseOptionalInt(parsed.searchParams.get('opcode')),
        sinceSeq: parseOptionalInt(parsed.searchParams.get('sinceSeq')),
        limit: parseOptionalInt(parsed.searchParams.get('limit')),
        includePayload: parseOptionalBool(parsed.searchParams.get('includePayload'))
      });
      sendJson(res, 200, { ok: true, count: items.length, items });
      return;
    }

    if (method === 'GET' && path === '/douyin/tasks-state') {
      sendJson(res, 200, { ok: true, states: collectTasksState() });
      return;
    }

    if (method === 'GET' && path === '/douyin/im-groups') {
      const partition = (parsed.searchParams.get('partition') || '').trim() || douyinPartition;
      const refresh = parseOptionalBool(parsed.searchParams.get('refresh')) === true;
      const groups = refresh
        ? await refreshDiscoveredImGroups(partition)
        : listDiscoveredImGroups(partition);
      sendJson(res, 200, { ok: true, partition, count: groups.length, groups });
      return;
    }

    if (method === 'GET' && path === '/douyin/account-sources') {
      const partition = (parsed.searchParams.get('partition') || '').trim() || douyinPartition;
      const refresh = parseOptionalBool(parsed.searchParams.get('refresh')) === true;
      const info = refresh
        ? await refreshDiscoveredAccountSources(partition)
        : listDiscoveredAccountSources(partition);
      sendJson(res, 200, { ok: true, info });
      return;
    }

    if (method === 'POST' && path === '/douyin/start-task') {
      const body = await readJsonBody(req);
      const task = normalizeDouyinTask(body);
      if (!task) {
        sendJson(res, 400, { ok: false, error: 'Invalid task config' });
        return;
      }
      startTask(task);
      sendJson(res, 200, { ok: true, task, states: collectTasksState() });
      return;
    }

    if (method === 'POST' && path === '/douyin/stop-task') {
      const body = await readJsonBody(req);
      const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
      if (!taskId) {
        sendJson(res, 400, { ok: false, error: 'taskId is required' });
        return;
      }
      const destroyWindow = typeof body.destroyWindow === 'boolean' ? body.destroyWindow : undefined;
      stopTask(taskId, destroyWindow);
      sendJson(res, 200, { ok: true, states: collectTasksState() });
      return;
    }

    const wsFrameMatch = path.match(/^\/capture\/ws\/frames\/(\d+)$/);
    if (method === 'GET' && wsFrameMatch) {
      const seq = Number(wsFrameMatch[1]);
      const item = store.getWsFrame(seq);
      if (!item) {
        sendJson(res, 404, { ok: false, error: 'WS frame not found' });
        return;
      }
      sendJson(res, 200, { ok: true, item });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (error) {
    sendJson(res, 500, {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

export function startDebugServerIfEnabled() {
  const port = parsePort(process.env.DOGEBOT_DEBUG_PORT);
  if (!port) return;
  if (debugServer) return;

  debugPort = port;
  debugToken = (process.env.DOGEBOT_DEBUG_TOKEN || '').trim();

  offCdpMessage = registerCdpMessageListener((win, method, params) => {
    void handleCdpMessage(win, method, params);
  });
  offCdpAttached = registerCdpAttachedListener((win) => {
    if (!store.isActive() || !store.shouldCaptureWindow(win.id)) return;
    void win.webContents.debugger.sendCommand('Network.enable', {
      maxResourceBufferSize: 1024 * 1024 * 50,
      maxTotalBufferSize: 1024 * 1024 * 100
    }).catch(() => undefined);
  });

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.on('error', (error) => {
    logDouyin('debug server error', error.message);
  });
  server.listen(debugPort, '127.0.0.1', () => {
    // 调试启动时即记录新建的 IM 连接，否则在会话建立后才开启抓包将无法匹配 URL。
    store.start({ urlFilter: 'frontier-im.douyin.com', captureResponseBodies: false, maxBodyBytes: 2 * 1024 * 1024 });
    logDouyin('debug server listening', {
      url: `http://127.0.0.1:${debugPort}`,
      authEnabled: Boolean(debugToken)
    });
  });
  debugServer = server;
}

export function stopDebugServer() {
  if (offCdpMessage) {
    offCdpMessage();
    offCdpMessage = undefined;
  }
  if (offCdpAttached) {
    offCdpAttached();
    offCdpAttached = undefined;
  }
  store.stop();
  if (debugServer) {
    debugServer.close();
    debugServer = undefined;
    debugPort = 0;
  }
}
