import type { DebugWsFrame } from './debug-capture.js';
import { decodeDouyinImWsPushFrame, extractAwemeIdsFromImMessage } from './douyin-im-proto.js';

// 从抓包缓存单独解码，不经过任务的时间水位、作品筛选和消息去重。
export function readGroupPayloads(
  frame: DebugWsFrame,
  gunzip: (bytes: Uint8Array) => Uint8Array,
  conversationId?: string
) {
  if (frame.direction !== 'received' || frame.opcode !== 2 || !frame.payloadBase64) return [];
  const url = new URL(frame.wsUrl);
  if (url.protocol !== 'wss:' || url.hostname !== 'frontier-im.douyin.com') return [];
  if (frame.truncated) throw new Error('帧被截断');
  const result = decodeDouyinImWsPushFrame(Buffer.from(frame.payloadBase64, 'base64'), gunzip, { debugGroups: true });
  if (result.decodeError) throw new Error(result.decodeError);
  return result.messages
    .filter((m) => m.conversationType === 2 && (!conversationId || m.conversationId === conversationId))
    .map((message) => ({
      seq: frame.seq,
      receivedAt: frame.timestamp,
      windowId: frame.windowId,
      requestId: frame.requestId,
      payloadLength: frame.payloadLength,
      cmd: result.cmd,
      ...message,
      awemeIds: extractAwemeIdsFromImMessage(message).awemeIds
    }));
}
