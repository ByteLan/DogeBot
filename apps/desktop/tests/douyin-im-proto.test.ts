import { describe, expect, it } from 'vitest';
import { readImConversationIds } from '../src/main/douyin/im-conversation.ts';
import { readGroupPayloads } from '../src/shared/debug-im.ts';
import {
  decodeDouyinImGroupsFromProto,
  decodeDouyinImHttpMessages,
  decodeDouyinImWsPushFrame,
  extractAwemeIdsFromImMessage,
  shouldAcceptImMessage
} from '../src/shared/douyin-im-proto.ts';

function encodeVarint(value: bigint | number): number[] {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function fieldVarint(fieldNum: number, value: bigint | number): Uint8Array {
  return Uint8Array.from([...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(value)]);
}

function fieldBytes(fieldNum: number, payload: Uint8Array): Uint8Array {
  const header = Uint8Array.from([...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(payload.length)]);
  const out = new Uint8Array(header.length + payload.length);
  out.set(header, 0);
  out.set(payload, header.length);
  return out;
}

function fieldString(fieldNum: number, value: string): Uint8Array {
  return fieldBytes(fieldNum, new TextEncoder().encode(value));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildMessageBody(params: {
  convId: string;
  convType: number;
  serverMsgId: bigint;
  convShortId: bigint;
  msgType: number;
  sender?: bigint;
  content: string;
  createTimeMs: number;
}): Uint8Array {
  return concatBytes(
    fieldString(1, params.convId),
    fieldVarint(2, params.convType),
    fieldVarint(3, params.serverMsgId),
    fieldVarint(5, params.convShortId),
    fieldVarint(6, params.msgType),
    fieldVarint(7, params.sender ?? 123456n),
    fieldString(8, params.content),
    fieldVarint(10, params.createTimeMs)
  );
}

describe('douyin-im-proto', () => {
  it('decodes group list including duplicate names with distinct conversationIds', () => {
    const convA = concatBytes(
      fieldString(1, '7717716404731986491'),
      fieldVarint(2, 7717716404731986491n),
      fieldVarint(3, 2),
      fieldBytes(50, fieldString(5, '干掉抖音'))
    );
    const convB = concatBytes(
      fieldString(1, '7702748402417549873'),
      fieldVarint(2, 7702748402417549873n),
      fieldVarint(3, 2),
      fieldBytes(50, fieldString(5, '同名群'))
    );
    const convC = concatBytes(
      fieldString(1, '7703220879295087119'),
      fieldVarint(2, 7703220879295087119n),
      fieldVarint(3, 2),
      fieldBytes(50, fieldString(5, '同名群'))
    );
    const privateChat = concatBytes(
      fieldString(1, '0:1:100:200'),
      fieldVarint(2, 999n),
      fieldVarint(3, 1),
      fieldBytes(50, fieldString(5, '私聊不应包含'))
    );
    const packet = fieldBytes(6, fieldBytes(610, concatBytes(
      fieldBytes(1, convA),
      fieldBytes(1, convB),
      fieldBytes(1, convC),
      fieldBytes(1, privateChat)
    )));

    const groups = decodeDouyinImGroupsFromProto(packet);
    expect(groups.map((g) => ({ id: g.conversationId, name: g.name }))).toEqual([
      { id: '7717716404731986491', name: '干掉抖音' },
      { id: '7702748402417549873', name: '同名群' },
      { id: '7703220879295087119', name: '同名群' }
    ]);
  });

  it('reads only group metadata from get_message_by_init, preserving same-name groups and ignoring history', () => {
    const conversation = (id: string, type = 2) => concatBytes(
      fieldString(1, id),
      fieldVarint(2, BigInt(id)),
      fieldVarint(3, type),
      fieldBytes(50, fieldString(5, '同名群'))
    );
    const row = (conv: Uint8Array) => fieldBytes(1, concatBytes(
      fieldBytes(1, conv),
      fieldBytes(2, conversation('999')) // 即使消息字段看起来像会话，也不能作为群返回
    ));
    const first = conversation('7700000000000000001');
    const second = conversation('7700000000000000002');
    const packet = fieldBytes(6, fieldBytes(2043, concatBytes(
      row(first), row(conversation('123', 1)), row(Uint8Array.of(0xff)), row(second), row(first)
    )));
    expect(decodeDouyinImGroupsFromProto(packet)).toMatchObject([
      { conversationId: '7700000000000000001', conversationShortId: '7700000000000000001', name: '同名群' },
      { conversationId: '7700000000000000002', conversationShortId: '7700000000000000002', name: '同名群' }
    ]);
    expect(decodeDouyinImGroupsFromProto(fieldBytes(6, fieldBytes(608, fieldBytes(1, first)))))
      .toMatchObject([{ conversationId: '7700000000000000001', name: '同名群' }]);
  });

  it('reads SDK IDs from inherited properties and keeps legacy conversation IDs precise', () => {
    const expected = { conversationId: '7700000000000000001', conversationShortId: '7700000000000000002' };
    const sdk = Object.create({ id: expected.conversationId, shortId: expected.conversationShortId });
    expect(readImConversationIds(sdk)).toEqual(expected);
    expect(readImConversationIds({ ...expected, id: 'other' })).toEqual(expected);
    expect(readImConversationIds({ shortId: 7700000000000000001n })?.conversationId).toBe(expected.conversationId);
    expect(readImConversationIds({ id: Number(expected.conversationId) })).toBeUndefined();
  });

  it('decodes WS cmd=500 push frame, heartbeats, and corrupt frames', () => {
    const heartbeat = decodeDouyinImWsPushFrame(Uint8Array.from([0x08, 0x01]));
    expect(heartbeat.isHeartbeat).toBe(true);
    expect(heartbeat.messages).toHaveLength(0);

    const corrupt = decodeDouyinImWsPushFrame(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]));
    expect(corrupt.isHeartbeat).toBe(false);
    expect(corrupt.decodeError).toBeTruthy();

    const msgBody = buildMessageBody({
      convId: '7717716404731986491',
      convType: 2,
      serverMsgId: 7722920553362802225n,
      convShortId: 7717716404731986491n,
      msgType: 8,
      content: JSON.stringify({ aweType: 800, itemId: '7722028638048226623', content_name: '小天fotos' }),
      createTimeMs: 1798132570111
    });
    const response = concatBytes(
      fieldVarint(1, 500),
      fieldBytes(6, fieldBytes(500, fieldBytes(5, msgBody)))
    );
    const pushFrame = fieldBytes(8, response);

    const decoded = decodeDouyinImWsPushFrame(pushFrame);
    expect(decoded.isHeartbeat).toBe(false);
    expect(decoded.cmd).toBe(500);
    expect(decoded.messages).toHaveLength(1);
    expect(decoded.messages[0].serverMessageId).toBe('7722920553362802225');
    expect(decoded.messages[0].msgType).toBe(8);
  });

  it('reads image post shares from message ext when the WS content field is empty', () => {
    const id = '7712345678901234567';
    const makeFrame = (msgType: number, convType = 2) => {
      const body = concatBytes(
        buildMessageBody({
          convId: '123', convType, serverMsgId: 1234n, convShortId: 123n,
          msgType, content: '', createTimeMs: 1000
        }),
        fieldBytes(9, fieldString(1, 'ignored')),
        fieldBytes(9, concatBytes(fieldString(1, 'a:share_item_id'), fieldString(2, id))),
        fieldBytes(9, concatBytes(fieldString(1, 'title_visible'), fieldString(2, 'true')))
      );
      return fieldBytes(8, concatBytes(fieldVarint(1, 500), fieldBytes(6, fieldBytes(500, fieldBytes(5, body)))));
    };
    const bytes = makeFrame(77);
    const [photo] = decodeDouyinImWsPushFrame(bytes).messages;
    expect(photo.content).toBe('');
    expect(photo.ext).toEqual({ 'a:share_item_id': id });
    expect(extractAwemeIdsFromImMessage(photo).awemeIds).toEqual([id]);
    expect(extractAwemeIdsFromImMessage({ ...photo, content: '{"itemId":"111"}' }).awemeIds).toEqual(['111']);
    expect(extractAwemeIdsFromImMessage({ ...photo, ext: { 'a:share_item_id': 'bad' } }).awemeIds).toEqual([]);
    expect(extractAwemeIdsFromImMessage({ ...photo, msgType: 50002 }).awemeIds).toEqual([]);

    const frame = {
      seq: 3, requestId: 'ws1', windowId: 1, timestamp: '2026-01-01T00:00:00Z',
      direction: 'received' as const, opcode: 2, wsUrl: 'wss://frontier-im.douyin.com/ws/v2?secret=private',
      payloadBase64: Buffer.from(bytes).toString('base64'), payloadLength: bytes.length
    };
    const capture = (data: typeof frame, group?: string) => readGroupPayloads(data, (b) => b, group);
    const logs = capture(frame, '123');
    expect(logs).toMatchObject([{ seq: 3, content: '', ext: { 'a:share_item_id': id, title_visible: 'true' }, awemeIds: [id] }]);
    expect(JSON.stringify(logs)).not.toContain('secret');
    expect(capture(frame, '999')).toEqual([]);
    expect(capture({ ...frame, payloadBase64: Buffer.from(makeFrame(77, 1)).toString('base64') })).toEqual([]);
    expect(capture({ ...frame, payloadBase64: Buffer.from(makeFrame(50002)).toString('base64') }))
      .toMatchObject([{ msgType: 50002, awemeIds: [], ext: { 'a:share_item_id': id } }]);
  });

  it('decodes fallback MessageBody inside Response.f6 for cmd in 100..599 and cmd=500 without f5', () => {
    const selfMsg = buildMessageBody({
      convId: '7717716404731986491',
      convType: 2,
      serverMsgId: 7722920553362809999n,
      convShortId: 7717716404731986491n,
      msgType: 8,
      sender: 998877665544n,
      content: JSON.stringify({ aweType: 800, itemId: '7722028638048229999' }),
      createTimeMs: 1798132570222
    });
    const cmd100Response = concatBytes(
      fieldVarint(1, 100),
      fieldBytes(6, fieldBytes(100, fieldBytes(2, selfMsg)))
    );
    const decoded100 = decodeDouyinImWsPushFrame(fieldBytes(8, cmd100Response));
    expect(decoded100.isHeartbeat).toBe(false);
    expect(decoded100.cmd).toBe(100);
    expect(decoded100.messages).toHaveLength(1);
    expect(decoded100.messages[0].serverMessageId).toBe('7722920553362809999');
    expect(decoded100.messages[0].sender).toBe('998877665544');

    const cmd500Alt = concatBytes(
      fieldVarint(1, 500),
      fieldBytes(6, fieldBytes(500, fieldBytes(9, selfMsg)))
    );
    const decoded500Alt = decodeDouyinImWsPushFrame(fieldBytes(8, cmd500Alt));
    expect(decoded500Alt.cmd).toBe(500);
    expect(decoded500Alt.messages).toHaveLength(1);
    expect(extractAwemeIdsFromImMessage(decoded500Alt.messages[0]).awemeIds).toEqual(['7722028638048229999']);
  });

  it('decodes HTTP protobuf messages and extracts aweme IDs from msgType 8/105/114 and text links', () => {
    const m8 = buildMessageBody({
      convId: '7717716404731986491',
      convType: 2,
      serverMsgId: 1001n,
      convShortId: 7717716404731986491n,
      msgType: 8,
      content: JSON.stringify({ aweType: 800, itemId: '7684249953249561908' }),
      createTimeMs: 1000
    });
    const m105 = buildMessageBody({
      convId: '7717716404731986491',
      convType: 2,
      serverMsgId: 1002n,
      convShortId: 7717716404731986491n,
      msgType: 105,
      content: JSON.stringify({ aweType: 10500, itemId: '7655187916834383091' }),
      createTimeMs: 2000
    });
    const m114 = buildMessageBody({
      convId: '7717716404731986491',
      convType: 2,
      serverMsgId: 1003n,
      convShortId: 7717716404731986491n,
      msgType: 114,
      content: JSON.stringify({ aweType: 11400, itemId: '7716108785920662257' }),
      createTimeMs: 3000
    });
    const m7 = buildMessageBody({
      convId: '7717716404731986491',
      convType: 2,
      serverMsgId: 1004n,
      convShortId: 7717716404731986491n,
      msgType: 7,
      content: JSON.stringify({
        text: '看这个 https://www.douyin.com/video/7199656679535938876 还有 https://v.douyin.com/AbCd123/'
      }),
      createTimeMs: 4000
    });

    const httpPacket = fieldBytes(6, fieldBytes(301, concatBytes(
      fieldBytes(1, m8),
      fieldBytes(1, m105),
      fieldBytes(1, m114),
      fieldBytes(1, m7)
    )));

    const result = decodeDouyinImHttpMessages(httpPacket);
    expect(result.decodeError).toBeUndefined();
    expect(result.messages).toHaveLength(4);

    expect(extractAwemeIdsFromImMessage(result.messages[0]).awemeIds).toEqual(['7684249953249561908']);
    expect(extractAwemeIdsFromImMessage(result.messages[1]).awemeIds).toEqual(['7655187916834383091']);
    expect(extractAwemeIdsFromImMessage(result.messages[2]).awemeIds).toEqual(['7716108785920662257']);
    expect(extractAwemeIdsFromImMessage(result.messages[3])).toEqual({
      awemeIds: ['7199656679535938876'],
      shortUrls: ['https://v.douyin.com/AbCd123/']
    });
  });

  it('deduplicates duplicate WS frames and enforces group filter and watermark', () => {
    const seen = new Set<string>();
    const baseMsg = {
      conversationId: '7717716404731986491',
      conversationShortId: '7717716404731986491',
      conversationType: 2,
      serverMessageId: '9001',
      msgType: 8,
      sender: '1',
      content: '{"itemId":"123456"}',
      createTimeMs: 5000
    };

    // 非目标群拒绝
    expect(shouldAcceptImMessage({ ...baseMsg, conversationId: '111', conversationShortId: '111' }, {
      targetGroupId: '7717716404731986491',
      startedAtMs: 1000,
      includeHistory: false,
      seenMessageIds: seen
    })).toBe(false);

    // 历史消息在 includeHistory=false 时拒绝
    expect(shouldAcceptImMessage({ ...baseMsg, createTimeMs: 500 }, {
      targetGroupId: '7717716404731986491',
      startedAtMs: 1000,
      includeHistory: false,
      seenMessageIds: seen
    })).toBe(false);

    // 历史消息在 includeHistory=true 时通过
    expect(shouldAcceptImMessage({ ...baseMsg, serverMessageId: '9000', createTimeMs: 500 }, {
      targetGroupId: '7717716404731986491',
      startedAtMs: 1000,
      includeHistory: true,
      seenMessageIds: seen
    })).toBe(true);

    // 首次新消息通过，双 WS 重复推包拦截
    expect(shouldAcceptImMessage(baseMsg, {
      targetGroupId: '7717716404731986491',
      startedAtMs: 1000,
      includeHistory: false,
      seenMessageIds: seen
    })).toBe(true);
    expect(shouldAcceptImMessage(baseMsg, {
      targetGroupId: '7717716404731986491',
      startedAtMs: 1000,
      includeHistory: false,
      seenMessageIds: seen
    })).toBe(false);
  });
});
