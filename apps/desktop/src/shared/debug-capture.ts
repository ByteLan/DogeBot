// 有界内存的调试抓包存储（纯逻辑、无 Electron 依赖），供主进程调试服务与单元测试复用。

export type DebugHttpRecord = {
  requestId: string;
  windowId: number;
  url: string;
  method: string;
  resourceType: string;
  status?: number;
  mimeType?: string;
  requestHeaders?: Record<string, string>;
  postData?: string;
  responseHeaders?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  bodyTruncated?: boolean;
  error?: string;
  startedAt: string;
  finishedAt?: string;
};

export type DebugWsConnection = {
  requestId: string;
  windowId: number;
  url: string;
  createdAt: string;
  closedAt?: string;
  frameCount: number;
};

export type DebugWsDirection = 'received' | 'sent';

export type DebugWsFrame = {
  seq: number;
  requestId: string;
  windowId: number;
  wsUrl: string;
  direction: DebugWsDirection;
  opcode: number;
  payloadLength: number;
  payloadText?: string;
  payloadBase64?: string;
  truncated?: boolean;
  timestamp: string;
};

export type DebugCaptureStartOptions = {
  windowIds?: number[];
  urlFilter?: string;
  captureResponseBodies?: boolean;
  maxBodyBytes?: number;
};

export type DebugHttpQuery = {
  windowId?: number;
  urlContains?: string;
  method?: string;
  status?: number;
  resourceType?: string;
  limit?: number;
  includeBody?: boolean;
};

export type DebugWsFrameQuery = {
  windowId?: number;
  requestId?: string;
  urlContains?: string;
  direction?: DebugWsDirection;
  opcode?: number;
  sinceSeq?: number;
  limit?: number;
  includePayload?: boolean;
};

export type DebugCaptureLimits = {
  maxHttp?: number;
  maxWsConnections?: number;
  maxWsFrames?: number;
  defaultMaxBodyBytes?: number;
};

export type DebugCaptureStatus = {
  active: boolean;
  startedAt: string;
  windowIds: number[];
  urlFilter: string;
  captureResponseBodies: boolean;
  maxBodyBytes: number;
  httpCount: number;
  wsConnectionCount: number;
  wsFrameCount: number;
  nextWsSeq: number;
};

const DEFAULT_MAX_HTTP = 500;
const DEFAULT_MAX_WS_CONNECTIONS = 100;
const DEFAULT_MAX_WS_FRAMES = 1000;
const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
const SKIP_BODY_RESOURCE_TYPES = new Set(['Image', 'Media', 'Font', 'Stylesheet', 'Script']);
const DEFAULT_BODY_RESOURCE_TYPES = new Set(['XHR', 'Fetch', 'Document', 'Other']);

function truncateStringByBytes(input: string, maxBytes: number): { value: string; truncated: boolean } {
  const bytes = Buffer.byteLength(input, 'utf8');
  if (bytes <= maxBytes) return { value: input, truncated: false };
  const sliced = Buffer.from(input, 'utf8').subarray(0, maxBytes).toString('utf8');
  return { value: sliced, truncated: true };
}

function truncateBase64ByBytes(input: string, maxBytes: number): { value: string; payloadLength: number; truncated: boolean } {
  const buf = Buffer.from(input, 'base64');
  if (buf.length <= maxBytes) return { value: input, payloadLength: buf.length, truncated: false };
  return {
    value: buf.subarray(0, maxBytes).toString('base64'),
    payloadLength: buf.length,
    truncated: true
  };
}

function normalizeLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return fallback;
  return Math.min(Math.floor(limit), max);
}

function makeHttpKey(windowId: number, requestId: string): string {
  return `${windowId}:${requestId}`;
}

export class DebugCaptureStore {
  private readonly maxHttp: number;
  private readonly maxWsConnections: number;
  private readonly maxWsFrames: number;
  private readonly defaultMaxBodyBytes: number;

  private active = false;
  private startedAt = '';
  private windowIds = new Set<number>();
  private urlFilter = '';
  private captureResponseBodies = true;
  private maxBodyBytes: number;

  private httpOrder: string[] = [];
  private httpMap = new Map<string, DebugHttpRecord>();
  private httpByRequestId = new Map<string, string[]>();

  private wsConnOrder: string[] = [];
  private wsConnMap = new Map<string, DebugWsConnection>();

  private wsFrames: DebugWsFrame[] = [];
  private nextSeq = 1;

  constructor(limits: DebugCaptureLimits = {}) {
    this.maxHttp = limits.maxHttp ?? DEFAULT_MAX_HTTP;
    this.maxWsConnections = limits.maxWsConnections ?? DEFAULT_MAX_WS_CONNECTIONS;
    this.maxWsFrames = limits.maxWsFrames ?? DEFAULT_MAX_WS_FRAMES;
    this.defaultMaxBodyBytes = limits.defaultMaxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxBodyBytes = this.defaultMaxBodyBytes;
  }

  start(options: DebugCaptureStartOptions = {}) {
    this.active = true;
    this.startedAt = new Date().toISOString();
    this.windowIds = new Set(
      Array.isArray(options.windowIds)
        ? options.windowIds.filter((id) => Number.isInteger(id) && id > 0)
        : []
    );
    this.urlFilter = typeof options.urlFilter === 'string' ? options.urlFilter.trim() : '';
    this.captureResponseBodies = options.captureResponseBodies !== false;
    this.maxBodyBytes = typeof options.maxBodyBytes === 'number' && Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? Math.floor(options.maxBodyBytes)
      : this.defaultMaxBodyBytes;
  }

  stop() {
    this.active = false;
  }

  clear() {
    this.httpOrder = [];
    this.httpMap.clear();
    this.httpByRequestId.clear();
    this.wsConnOrder = [];
    this.wsConnMap.clear();
    this.wsFrames = [];
    this.nextSeq = 1;
  }

  isActive(): boolean {
    return this.active;
  }

  shouldCaptureWindow(windowId: number): boolean {
    if (!this.active) return false;
    if (this.windowIds.size === 0) return true;
    return this.windowIds.has(windowId);
  }

  private matchesUrlFilter(url: string): boolean {
    if (!this.urlFilter) return true;
    return url.includes(this.urlFilter);
  }

  shouldFetchBody(resourceType: string, url: string): boolean {
    if (!this.active || !this.captureResponseBodies) return false;
    if (this.urlFilter) return url.includes(this.urlFilter);
    if (SKIP_BODY_RESOURCE_TYPES.has(resourceType)) return false;
    return DEFAULT_BODY_RESOURCE_TYPES.has(resourceType);
  }

  private evictHttpIfNeeded() {
    while (this.httpOrder.length > this.maxHttp) {
      const oldestKey = this.httpOrder.shift();
      if (!oldestKey) break;
      const record = this.httpMap.get(oldestKey);
      this.httpMap.delete(oldestKey);
      if (record) {
        const list = this.httpByRequestId.get(record.requestId);
        if (list) {
          const next = list.filter((k) => k !== oldestKey);
          if (next.length === 0) this.httpByRequestId.delete(record.requestId);
          else this.httpByRequestId.set(record.requestId, next);
        }
      }
    }
  }

  private evictWsConnIfNeeded() {
    while (this.wsConnOrder.length > this.maxWsConnections) {
      const oldestKey = this.wsConnOrder.shift();
      if (!oldestKey) break;
      this.wsConnMap.delete(oldestKey);
    }
  }

  private evictWsFramesIfNeeded() {
    if (this.wsFrames.length > this.maxWsFrames) {
      this.wsFrames.splice(0, this.wsFrames.length - this.maxWsFrames);
    }
  }

  recordRequestWillBeSent(params: {
    windowId: number;
    requestId: string;
    url: string;
    method: string;
    resourceType?: string;
    requestHeaders?: Record<string, string>;
    postData?: string;
    timestamp?: string;
  }) {
    if (!this.shouldCaptureWindow(params.windowId)) return;
    if (!this.matchesUrlFilter(params.url)) return;
    const key = makeHttpKey(params.windowId, params.requestId);
    const existing = this.httpMap.get(key);
    const record: DebugHttpRecord = {
      ...(existing || {}),
      requestId: params.requestId,
      windowId: params.windowId,
      url: params.url,
      method: params.method,
      resourceType: params.resourceType || existing?.resourceType || 'Other',
      requestHeaders: params.requestHeaders ?? existing?.requestHeaders,
      postData: params.postData !== undefined
        ? truncateStringByBytes(params.postData, this.maxBodyBytes).value
        : existing?.postData,
      startedAt: existing?.startedAt || params.timestamp || new Date().toISOString()
    };
    if (!existing) {
      this.httpOrder.push(key);
      const list = this.httpByRequestId.get(params.requestId) || [];
      list.push(key);
      this.httpByRequestId.set(params.requestId, list);
    }
    this.httpMap.set(key, record);
    this.evictHttpIfNeeded();
  }

  recordResponseReceived(params: {
    windowId: number;
    requestId: string;
    url?: string;
    status: number;
    mimeType?: string;
    resourceType?: string;
    responseHeaders?: Record<string, string>;
  }): DebugHttpRecord | undefined {
    if (!this.shouldCaptureWindow(params.windowId)) return undefined;
    const key = makeHttpKey(params.windowId, params.requestId);
    const existing = this.httpMap.get(key);
    const url = params.url || existing?.url || '';
    if (!existing && !this.matchesUrlFilter(url)) return undefined;
    const record: DebugHttpRecord = existing || {
      requestId: params.requestId,
      windowId: params.windowId,
      url,
      method: 'GET',
      resourceType: params.resourceType || 'Other',
      startedAt: new Date().toISOString()
    };
    record.status = params.status;
    if (params.url) record.url = params.url;
    if (params.mimeType) record.mimeType = params.mimeType;
    if (params.resourceType) record.resourceType = params.resourceType;
    if (params.responseHeaders) record.responseHeaders = params.responseHeaders;
    if (!existing) {
      this.httpOrder.push(key);
      const list = this.httpByRequestId.get(params.requestId) || [];
      list.push(key);
      this.httpByRequestId.set(params.requestId, list);
      this.httpMap.set(key, record);
      this.evictHttpIfNeeded();
    }
    return record;
  }

  recordResponseBody(params: {
    windowId: number;
    requestId: string;
    body: string;
    base64Encoded: boolean;
    finishedAt?: string;
  }) {
    const key = makeHttpKey(params.windowId, params.requestId);
    const record = this.httpMap.get(key);
    if (!record) return;
    record.finishedAt = params.finishedAt || new Date().toISOString();
    if (params.base64Encoded) {
      const result = truncateBase64ByBytes(params.body, this.maxBodyBytes);
      record.bodyBase64 = result.value;
      record.bodyTruncated = result.truncated;
      delete record.body;
      return;
    }
    const result = truncateStringByBytes(params.body, this.maxBodyBytes);
    record.body = result.value;
    record.bodyTruncated = result.truncated;
    delete record.bodyBase64;
  }

  recordLoadingFailed(params: {
    windowId: number;
    requestId: string;
    errorText: string;
    finishedAt?: string;
  }) {
    const key = makeHttpKey(params.windowId, params.requestId);
    const record = this.httpMap.get(key);
    if (!record) return;
    record.error = params.errorText;
    record.finishedAt = params.finishedAt || new Date().toISOString();
  }

  getHttpRecord(windowId: number, requestId: string): DebugHttpRecord | undefined {
    return this.httpMap.get(makeHttpKey(windowId, requestId));
  }

  recordWsCreated(params: {
    windowId: number;
    requestId: string;
    url: string;
    createdAt?: string;
  }) {
    if (!this.shouldCaptureWindow(params.windowId)) return;
    if (!this.matchesUrlFilter(params.url)) return;
    const key = makeHttpKey(params.windowId, params.requestId);
    if (!this.wsConnMap.has(key)) this.wsConnOrder.push(key);
    this.wsConnMap.set(key, {
      requestId: params.requestId,
      windowId: params.windowId,
      url: params.url,
      createdAt: params.createdAt || new Date().toISOString(),
      frameCount: 0
    });
    this.evictWsConnIfNeeded();
  }

  recordWsFrame(params: {
    windowId: number;
    requestId: string;
    direction: DebugWsDirection;
    opcode: number;
    payloadData: string;
    timestamp?: string;
  }): DebugWsFrame | undefined {
    if (!this.shouldCaptureWindow(params.windowId)) return undefined;
    const key = makeHttpKey(params.windowId, params.requestId);
    const conn = this.wsConnMap.get(key);
    const wsUrl = conn?.url || '';
    if (this.urlFilter && !wsUrl.includes(this.urlFilter)) return undefined;

    let frame: DebugWsFrame;
    if (params.opcode === 1) {
      const payloadLength = Buffer.byteLength(params.payloadData, 'utf8');
      const truncatedResult = truncateStringByBytes(params.payloadData, this.maxBodyBytes);
      frame = {
        seq: this.nextSeq++,
        requestId: params.requestId,
        windowId: params.windowId,
        wsUrl,
        direction: params.direction,
        opcode: params.opcode,
        payloadLength,
        payloadText: truncatedResult.value,
        ...(truncatedResult.truncated ? { truncated: true } : {}),
        timestamp: params.timestamp || new Date().toISOString()
      };
    } else {
      const truncatedResult = truncateBase64ByBytes(params.payloadData, this.maxBodyBytes);
      frame = {
        seq: this.nextSeq++,
        requestId: params.requestId,
        windowId: params.windowId,
        wsUrl,
        direction: params.direction,
        opcode: params.opcode,
        payloadLength: truncatedResult.payloadLength,
        payloadBase64: truncatedResult.value,
        ...(truncatedResult.truncated ? { truncated: true } : {}),
        timestamp: params.timestamp || new Date().toISOString()
      };
    }

    if (conn) conn.frameCount += 1;
    this.wsFrames.push(frame);
    this.evictWsFramesIfNeeded();
    return frame;
  }

  recordWsClosed(params: {
    windowId: number;
    requestId: string;
    closedAt?: string;
  }) {
    const key = makeHttpKey(params.windowId, params.requestId);
    const conn = this.wsConnMap.get(key);
    if (!conn) return;
    conn.closedAt = params.closedAt || new Date().toISOString();
  }

  getStatus(): DebugCaptureStatus {
    return {
      active: this.active,
      startedAt: this.startedAt,
      windowIds: [...this.windowIds],
      urlFilter: this.urlFilter,
      captureResponseBodies: this.captureResponseBodies,
      maxBodyBytes: this.maxBodyBytes,
      httpCount: this.httpOrder.length,
      wsConnectionCount: this.wsConnOrder.length,
      wsFrameCount: this.wsFrames.length,
      nextWsSeq: this.nextSeq
    };
  }

  listHttp(query: DebugHttpQuery = {}): DebugHttpRecord[] {
    const limit = normalizeLimit(query.limit, 100, this.maxHttp);
    const methodFilter = query.method ? query.method.toUpperCase() : '';
    const urlContains = query.urlContains || '';
    const resourceType = query.resourceType || '';
    const includeBody = Boolean(query.includeBody);
    const matched: DebugHttpRecord[] = [];
    for (let i = this.httpOrder.length - 1; i >= 0; i--) {
      const key = this.httpOrder[i];
      const record = this.httpMap.get(key);
      if (!record) continue;
      if (query.windowId !== undefined && record.windowId !== query.windowId) continue;
      if (urlContains && !record.url.includes(urlContains)) continue;
      if (methodFilter && record.method.toUpperCase() !== methodFilter) continue;
      if (query.status !== undefined && record.status !== query.status) continue;
      if (resourceType && record.resourceType !== resourceType) continue;
      if (includeBody) {
        matched.push({ ...record });
      } else {
        const { body: _body, bodyBase64: _bodyBase64, ...summary } = record;
        matched.push(summary);
      }
      if (matched.length >= limit) break;
    }
    return matched;
  }

  getHttp(requestId: string): DebugHttpRecord | undefined {
    const keys = this.httpByRequestId.get(requestId);
    if (!keys || keys.length === 0) return undefined;
    const latestKey = keys[keys.length - 1];
    const record = this.httpMap.get(latestKey);
    return record ? { ...record } : undefined;
  }

  listWsConnections(windowId?: number): DebugWsConnection[] {
    const result: DebugWsConnection[] = [];
    for (let i = this.wsConnOrder.length - 1; i >= 0; i--) {
      const key = this.wsConnOrder[i];
      const conn = this.wsConnMap.get(key);
      if (!conn) continue;
      if (windowId !== undefined && conn.windowId !== windowId) continue;
      result.push({ ...conn });
    }
    return result;
  }

  listWsFrames(query: DebugWsFrameQuery = {}): DebugWsFrame[] {
    const limit = normalizeLimit(query.limit, 100, this.maxWsFrames);
    const urlContains = query.urlContains || '';
    const includePayload = Boolean(query.includePayload);
    const matched: DebugWsFrame[] = [];
    for (let i = this.wsFrames.length - 1; i >= 0; i--) {
      const frame = this.wsFrames[i];
      if (query.windowId !== undefined && frame.windowId !== query.windowId) continue;
      if (query.requestId && frame.requestId !== query.requestId) continue;
      if (urlContains && !frame.wsUrl.includes(urlContains)) continue;
      if (query.direction && frame.direction !== query.direction) continue;
      if (query.opcode !== undefined && frame.opcode !== query.opcode) continue;
      if (query.sinceSeq !== undefined && frame.seq <= query.sinceSeq) continue;
      if (includePayload) {
        matched.push({ ...frame });
      } else {
        const { payloadText: _text, payloadBase64: _b64, ...summary } = frame;
        matched.push(summary);
      }
      if (matched.length >= limit) break;
    }
    return matched.reverse();
  }

  getWsFrame(seq: number): DebugWsFrame | undefined {
    const frame = this.wsFrames.find((item) => item.seq === seq);
    return frame ? { ...frame } : undefined;
  }
}
