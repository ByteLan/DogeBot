// 抖音 Web IM 的纯 ES2022 Protobuf Wire Format 解码与消息过滤工具（零 Node/Electron 依赖）。
import type { DouyinImGroupInfo } from './types.js';

export type ProtoField =
  | { f: number; w: 0; v: bigint }
  | { f: number; w: 1; v: bigint }
  | { f: number; w: 2; raw: Uint8Array }
  | { f: number; w: 5; v: number };

export type DecodedImMessage = {
  conversationId: string;
  conversationShortId: string;
  conversationType: number;
  serverMessageId: string;
  msgType: number;
  sender: string;
  content: string;
  ext?: Record<string, string>;
  createTimeMs: number;
};

export type ImWsDecodeResult = {
  isHeartbeat: boolean;
  cmd?: number;
  messages: DecodedImMessage[];
  decodeError?: string;
};

export type ImHttpDecodeResult = {
  messages: DecodedImMessage[];
  decodeError?: string;
};

export type ImMessageVideoExtract = {
  awemeIds: string[];
  shortUrls: string[];
};

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_FIELDS = 50_000;
const MAX_FIELD_NUMBER = 536_870_911;

function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function maybeGunzip(bytes: Uint8Array, gunzip?: (data: Uint8Array) => Uint8Array): Uint8Array {
  if (!gunzip || !isGzip(bytes)) return bytes;
  try {
    return gunzip(bytes);
  } catch {
    return bytes;
  }
}

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; offset: number } | undefined {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < bytes.length) {
    const b = bytes[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, offset: pos };
    shift += 7n;
    if (shift > 70n) return undefined;
  }
  return undefined;
}

function readU64LE(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + i]);
  }
  return value;
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset])
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)
  ) >>> 0;
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return '';
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return undefined;
  }
}

export function decodeProtoFields(
  bytes: Uint8Array,
  options?: { maxDepth?: number; gunzip?: (data: Uint8Array) => Uint8Array }
): ProtoField[] | undefined {
  if (!bytes || bytes.length === 0) return [];
  const data = maybeGunzip(bytes, options?.gunzip);
  const fields: ProtoField[] = [];
  let offset = 0;
  let count = 0;
  while (offset < data.length) {
    count += 1;
    if (count > DEFAULT_MAX_FIELDS) return undefined;
    const tagRes = readVarint(data, offset);
    if (!tagRes) return undefined;
    const fieldNumber = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);
    offset = tagRes.offset;
    if (!Number.isInteger(fieldNumber) || fieldNumber <= 0 || fieldNumber > MAX_FIELD_NUMBER) {
      return undefined;
    }

    if (wireType === 0) {
      const val = readVarint(data, offset);
      if (!val) return undefined;
      offset = val.offset;
      fields.push({ f: fieldNumber, w: 0, v: val.value });
    } else if (wireType === 1) {
      if (offset + 8 > data.length) return undefined;
      fields.push({ f: fieldNumber, w: 1, v: readU64LE(data, offset) });
      offset += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(data, offset);
      if (!lenRes) return undefined;
      const len = Number(lenRes.value);
      offset = lenRes.offset;
      if (!Number.isInteger(len) || len < 0 || offset + len > data.length) return undefined;
      const raw = data.subarray(offset, offset + len);
      offset += len;
      fields.push({ f: fieldNumber, w: 2, raw });
    } else if (wireType === 5) {
      if (offset + 4 > data.length) return undefined;
      fields.push({ f: fieldNumber, w: 5, v: readU32LE(data, offset) });
      offset += 4;
    } else {
      return undefined;
    }
  }
  return fields;
}

function getField(fields: ProtoField[], num: number): ProtoField | undefined {
  return fields.find((field) => field.f === num);
}

function getFields(fields: ProtoField[], num: number): ProtoField[] {
  return fields.filter((field) => field.f === num);
}

function getVarintString(fields: ProtoField[], num: number): string {
  const field = getField(fields, num);
  if (!field) return '';
  if (field.w === 0 || field.w === 1) return field.v.toString();
  return '';
}

function getVarintNumber(fields: ProtoField[], num: number): number {
  const field = getField(fields, num);
  if (!field) return 0;
  if (field.w === 0 || field.w === 1) {
    const numVal = Number(field.v);
    return Number.isSafeInteger(numVal) ? numVal : 0;
  }
  return 0;
}

function getString(fields: ProtoField[], num: number): string {
  const field = getField(fields, num);
  if (!field || field.w !== 2) return '';
  return decodeUtf8(field.raw) ?? '';
}

function getNestedFields(
  fields: ProtoField[],
  num: number,
  options?: { gunzip?: (data: Uint8Array) => Uint8Array }
): ProtoField[] | undefined {
  const field = getField(fields, num);
  if (!field || field.w !== 2 || field.raw.length === 0) return undefined;
  return decodeProtoFields(field.raw, options);
}

function parseGroupInfoFromConversationFields(
  convFields: ProtoField[],
  nowIso: string,
  options?: { gunzip?: (data: Uint8Array) => Uint8Array }
): DouyinImGroupInfo | undefined {
  const convType = getVarintNumber(convFields, 3);
  if (convType !== 2) return undefined;
  const conversationId = getString(convFields, 1).trim();
  const conversationShortId = getVarintString(convFields, 2).trim() || conversationId;
  if (!conversationId) return undefined;
  const coreFields = getNestedFields(convFields, 50, options);
  const name = coreFields ? getString(coreFields, 5).trim() : '';
  return {
    conversationId,
    conversationShortId,
    name: name || conversationId,
    updatedAt: nowIso
  };
}

export function decodeDouyinImGroupsFromProto(
  bytes: Uint8Array,
  gunzip?: (data: Uint8Array) => Uint8Array
): DouyinImGroupInfo[] {
  const root = decodeProtoFields(bytes, { gunzip });
  if (!root) return [];
  const body = getNestedFields(root, 6, { gunzip });
  if (!body) return [];
  const nowIso = new Date().toISOString();
  const groups = new Map<string, DouyinImGroupInfo>();

  // get_info_list / get_info 直接返回会话；get_message_by_init 的每行将会话和历史消息分开存放。
  for (const command of [2043, 610, 608]) {
    const response = getNestedFields(body, command, { gunzip });
    if (!response) continue;
    for (const item of getFields(response, 1)) {
      if (item.w !== 2) continue;
      const row = decodeProtoFields(item.raw, { gunzip });
      if (!row) continue;
      // 6.2043.1[].1 是会话元数据，跳过同级的 .2[] 消息，避免把消息字段误识别为群。
      const convFields = command === 2043 ? getNestedFields(row, 1, { gunzip }) : row;
      if (!convFields) continue;
      const group = parseGroupInfoFromConversationFields(convFields, nowIso, { gunzip });
      if (group) groups.set(group.conversationId, group);
    }
  }

  return [...groups.values()];
}

function readMessageExt(fields: ProtoField[], includeAll: boolean): Record<string, string> {
  const ext: Record<string, string> = Object.create(null);
  for (const field of fields) {
    if (field.f !== 9 || field.w !== 2) continue;
    const entry = decodeProtoFields(field.raw);
    if (!entry) continue;
    const key = getString(entry, 1);
    if (key && (includeAll || key === 'a:share_item_id')) ext[key] = getString(entry, 2);
  }
  return ext;
}

function parseMessageBodyFields(fields: ProtoField[], debugGroups = false): DecodedImMessage | undefined {
  const conversationIdField = getField(fields, 1);
  if (!conversationIdField || conversationIdField.w !== 2) return undefined;
  const conversationId = decodeUtf8(conversationIdField.raw)?.trim() ?? '';
  if (!conversationId || !/^\d[\d:]*$/.test(conversationId)) return undefined;

  const contentField = getField(fields, 8);
  if (!contentField || contentField.w !== 2) return undefined;
  const content = decodeUtf8(contentField.raw);
  if (content === undefined) return undefined;

  const serverMessageId = getVarintString(fields, 3);
  if (!serverMessageId || serverMessageId === '0') return undefined;

  const conversationType = getVarintNumber(fields, 2);
  const conversationShortId = getVarintString(fields, 5) || conversationId;
  const msgType = getVarintNumber(fields, 6);
  const sender = getVarintString(fields, 7);
  const createTimeMs = getVarintNumber(fields, 10);

  if (conversationType !== 1 && conversationType !== 2 && conversationType !== 3) return undefined;
  if (msgType <= 0 && !content.startsWith('{')) return undefined;
  const includeExt = debugGroups && conversationType === 2;

  return {
    conversationId,
    conversationShortId,
    conversationType,
    serverMessageId,
    msgType,
    sender,
    content,
    ...(includeExt || msgType === 77 ? { ext: readMessageExt(fields, includeExt) } : {}),
    createTimeMs
  };
}

export function decodeDouyinImWsPushFrame(
  bytes: Uint8Array,
  gunzip?: (data: Uint8Array) => Uint8Array,
  options?: { debugGroups?: boolean }
): ImWsDecodeResult {
  if (!bytes || bytes.length <= 4) {
    return { isHeartbeat: true, messages: [] };
  }
  const pushFrame = decodeProtoFields(bytes, { gunzip });
  if (!pushFrame) {
    return { isHeartbeat: false, messages: [], decodeError: 'PushFrame Protobuf 解码失败' };
  }
  const payloadField = getField(pushFrame, 8);
  if (!payloadField || payloadField.w !== 2 || payloadField.raw.length === 0) {
    return { isHeartbeat: true, messages: [] };
  }
  const responseFields = decodeProtoFields(payloadField.raw, { gunzip });
  if (!responseFields) {
    // 可能是心跳或非 Protobuf 文本回执（例如 json/ack），检查是否为可读 JSON 再决定是否报错
    const text = decodeUtf8(payloadField.raw);
    if (text && (text.startsWith('{') || text.startsWith('['))) {
      return { isHeartbeat: true, messages: [] };
    }
    return { isHeartbeat: false, messages: [], decodeError: 'WS Response Protobuf 解码失败' };
  }
  const cmd = getVarintNumber(responseFields, 1);
  const bodyField = getNestedFields(responseFields, 6, { gunzip });
  if (cmd === 500) {
    const notify500 = bodyField ? getNestedFields(bodyField, 500, { gunzip }) : undefined;
    const msgFields = notify500 ? getNestedFields(notify500, 5, { gunzip }) : undefined;
    if (msgFields) {
      const parsed = parseMessageBodyFields(msgFields, options?.debugGroups);
      if (parsed) {
        return { isHeartbeat: false, cmd, messages: [parsed] };
      }
    }
  }
  if (bodyField && cmd >= 100 && cmd < 600) {
    const found = new Map<string, DecodedImMessage>();
    collectHttpMessages(bodyField, found, 0, 6, gunzip, options?.debugGroups);
    if (found.size > 0) {
      return { isHeartbeat: false, cmd, messages: [...found.values()] };
    }
  }
  return { isHeartbeat: false, cmd, messages: [] };
}

function collectHttpMessages(
  fields: ProtoField[],
  out: Map<string, DecodedImMessage>,
  depth: number,
  maxDepth: number,
  gunzip?: (data: Uint8Array) => Uint8Array,
  debugGroups = false
) {
  if (depth > maxDepth) return;
  const candidate = parseMessageBodyFields(fields, debugGroups);
  if (candidate) {
    out.set(candidate.serverMessageId, candidate);
    return;
  }
  for (const field of fields) {
    if (field.w !== 2 || field.raw.length < 4) continue;
    // 跳过明显的纯 JSON 文本块，避免无意义的递归尝试
    if (field.raw[0] === 0x7b /* '{' */ || field.raw[0] === 0x5b /* '[' */) continue;
    const nested = decodeProtoFields(field.raw, { gunzip });
    if (nested && nested.length > 0) {
      collectHttpMessages(nested, out, depth + 1, maxDepth, gunzip, debugGroups);
    }
  }
}

export function decodeDouyinImHttpMessages(
  bytes: Uint8Array,
  gunzip?: (data: Uint8Array) => Uint8Array,
  maxDepth = DEFAULT_MAX_DEPTH
): ImHttpDecodeResult {
  if (!bytes || bytes.length === 0) {
    return { messages: [] };
  }
  const root = decodeProtoFields(bytes, { gunzip });
  if (!root) {
    return { messages: [], decodeError: 'HTTP Protobuf 响应解码失败' };
  }
  const found = new Map<string, DecodedImMessage>();
  collectHttpMessages(root, found, 0, maxDepth, gunzip);
  return { messages: [...found.values()] };
}

const DIRECT_VIDEO_LINK_PATTERNS = [
  /https?:\/\/(?:www\.|m\.)?douyin\.com\/(?:video|note)\/(\d+)/gi,
  /https?:\/\/(?:www\.|m\.)?douyin\.com\/[^\s"'<>]*[?&]modal_id=(\d+)/gi,
  /https?:\/\/(?:www\.)?iesdouyin\.com\/share\/video\/(\d+)/gi
];

const SHORT_LINK_PATTERN = /https?:\/\/v\.douyin\.com\/[A-Za-z0-9_-]+\/?/gi;

export function extractAwemeIdsFromText(text: string): ImMessageVideoExtract {
  const awemeSet = new Set<string>();
  const shortSet = new Set<string>();
  if (!text) return { awemeIds: [], shortUrls: [] };

  for (const pattern of DIRECT_VIDEO_LINK_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const id = match[1]?.trim();
      if (id && /^\d+$/.test(id)) awemeSet.add(id);
    }
  }

  SHORT_LINK_PATTERN.lastIndex = 0;
  let shortMatch: RegExpExecArray | null;
  while ((shortMatch = SHORT_LINK_PATTERN.exec(text)) !== null) {
    shortSet.add(shortMatch[0]);
  }

  return { awemeIds: [...awemeSet], shortUrls: [...shortSet] };
}

function addNumericId(target: Set<string>, value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    target.add(String(value));
    return;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) target.add(trimmed);
  }
}

export function extractAwemeIdsFromImMessage(msg: Partial<Pick<DecodedImMessage, 'msgType' | 'content' | 'ext'>>): ImMessageVideoExtract {
  const raw = typeof msg.content === 'string' ? msg.content.trim() : '';

  const awemeSet = new Set<string>();
  const shortSet = new Set<string>();

  let parsed: Record<string, unknown> | undefined;
  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }
  }

  if (parsed) {
    // 实测 msgType 8 (aweType 800)、105 (aweType 10500)、114 (aweType 11400) 均使用 itemId
    addNumericId(awemeSet, parsed.itemId);
    addNumericId(awemeSet, parsed.aweme_id);
    addNumericId(awemeSet, parsed.awemeId);

    const text = typeof parsed.text === 'string' ? parsed.text : '';
    if (text) {
      const fromText = extractAwemeIdsFromText(text);
      for (const id of fromText.awemeIds) awemeSet.add(id);
      for (const url of fromText.shortUrls) shortSet.add(url);
    }
  } else {
    const fromRaw = extractAwemeIdsFromText(raw);
    for (const id of fromRaw.awemeIds) awemeSet.add(id);
    for (const url of fromRaw.shortUrls) shortSet.add(url);
  }

  // 图文实时帧常只有字段 9 中的作品 ID。50002 等控制消息也可能携带该键，不可当作分享。
  if (msg.msgType === 77 && awemeSet.size === 0) {
    const shared = msg.ext?.['a:share_item_id']?.trim();
    if (shared && /^[1-9]\d{0,19}$/.test(shared)) awemeSet.add(shared);
  }
  return { awemeIds: [...awemeSet], shortUrls: [...shortSet] };
}

export function shouldAcceptImMessage(
  msg: DecodedImMessage,
  ctx: {
    targetGroupId: string;
    startedAtMs: number;
    includeHistory: boolean;
    seenMessageIds: Set<string>;
  }
): boolean {
  const target = ctx.targetGroupId.trim();
  if (!target) return false;
  if (msg.conversationId !== target && msg.conversationShortId !== target) return false;
  if (ctx.seenMessageIds.has(msg.serverMessageId)) return false;
  if (!ctx.includeHistory && msg.createTimeMs > 0 && msg.createTimeMs < ctx.startedAtMs) {
    return false;
  }
  ctx.seenMessageIds.add(msg.serverMessageId);
  return true;
}
