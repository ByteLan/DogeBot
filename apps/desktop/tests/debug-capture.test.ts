import { describe, expect, it } from 'vitest';
import { DebugCaptureStore } from '../src/shared/debug-capture.ts';

describe('DebugCaptureStore', () => {
  it('ignores events while stopped and records HTTP/WS after start', () => {
    const store = new DebugCaptureStore();
    store.recordRequestWillBeSent({
      windowId: 1,
      requestId: 'r1',
      url: 'https://www.douyin.com/aweme/v1/web/im/list',
      method: 'GET',
      resourceType: 'Fetch'
    });
    expect(store.listHttp()).toHaveLength(0);

    store.start({ captureResponseBodies: true });
    store.recordRequestWillBeSent({
      windowId: 1,
      requestId: 'r1',
      url: 'https://www.douyin.com/aweme/v1/web/im/list',
      method: 'POST',
      resourceType: 'Fetch',
      postData: '{"cursor":0}'
    });
    store.recordResponseReceived({
      windowId: 1,
      requestId: 'r1',
      status: 200,
      mimeType: 'application/json'
    });
    store.recordResponseBody({
      windowId: 1,
      requestId: 'r1',
      body: '{"ok":true}',
      base64Encoded: false
    });

    const summary = store.listHttp();
    expect(summary).toHaveLength(1);
    expect(summary[0].status).toBe(200);
    expect(summary[0].body).toBeUndefined();

    const detail = store.getHttp('r1');
    expect(detail?.body).toBe('{"ok":true}');
    expect(detail?.bodyTruncated).toBe(false);

    store.stop();
    store.recordRequestWillBeSent({
      windowId: 1,
      requestId: 'r2',
      url: 'https://www.douyin.com/after-stop',
      method: 'GET'
    });
    expect(store.listHttp()).toHaveLength(1);
  });

  it('evicts oldest HTTP records and WS frames when reaching capacity', () => {
    const store = new DebugCaptureStore({ maxHttp: 2, maxWsConnections: 2, maxWsFrames: 3 });
    store.start();

    for (const id of ['r1', 'r2', 'r3']) {
      store.recordRequestWillBeSent({
        windowId: 1,
        requestId: id,
        url: `https://example.com/${id}`,
        method: 'GET'
      });
    }
    expect(store.listHttp().map((item) => item.requestId)).toEqual(['r3', 'r2']);
    expect(store.getHttp('r1')).toBeUndefined();

    store.recordWsCreated({ windowId: 1, requestId: 'w1', url: 'wss://im.example.com/ws' });
    for (let i = 1; i <= 5; i += 1) {
      store.recordWsFrame({
        windowId: 1,
        requestId: 'w1',
        direction: i % 2 === 0 ? 'sent' : 'received',
        opcode: 1,
        payloadData: `msg-${i}`
      });
    }

    const frames = store.listWsFrames({ includePayload: true });
    expect(frames.map((f) => f.payloadText)).toEqual(['msg-3', 'msg-4', 'msg-5']);
    expect(frames.map((f) => f.seq)).toEqual([3, 4, 5]);
    expect(store.listWsConnections()[0].frameCount).toBe(5);
  });

  it('filters by windowId, urlFilter, resourceType, and truncates oversized bodies/frames', () => {
    const store = new DebugCaptureStore({ defaultMaxBodyBytes: 8 });
    store.start({ windowIds: [2], urlFilter: 'im', captureResponseBodies: true });

    expect(store.shouldCaptureWindow(1)).toBe(false);
    expect(store.shouldCaptureWindow(2)).toBe(true);
    expect(store.shouldFetchBody('Image', 'https://example.com/im/avatar.png')).toBe(true);
    expect(store.shouldFetchBody('Fetch', 'https://example.com/other')).toBe(false);

    store.recordRequestWillBeSent({
      windowId: 2,
      requestId: 'r-skip',
      url: 'https://example.com/other',
      method: 'GET'
    });
    store.recordRequestWillBeSent({
      windowId: 2,
      requestId: 'r-ok',
      url: 'https://example.com/im/pull',
      method: 'POST',
      resourceType: 'Fetch'
    });
    store.recordResponseBody({
      windowId: 2,
      requestId: 'r-ok',
      body: '0123456789abcdef',
      base64Encoded: false
    });

    expect(store.listHttp()).toHaveLength(1);
    const http = store.getHttp('r-ok');
    expect(http?.body).toBe('01234567');
    expect(http?.bodyTruncated).toBe(true);

    const rawBin = Buffer.from('ABCDEFGHIJKLMNOP');
    store.recordWsCreated({ windowId: 2, requestId: 'w2', url: 'wss://example.com/im/ws' });
    const binFrame = store.recordWsFrame({
      windowId: 2,
      requestId: 'w2',
      direction: 'received',
      opcode: 2,
      payloadData: rawBin.toString('base64')
    });
    expect(binFrame?.payloadLength).toBe(16);
    expect(binFrame?.truncated).toBe(true);
    expect(Buffer.from(binFrame?.payloadBase64 || '', 'base64').toString('utf8')).toBe('ABCDEFGH');

    store.clear();
    expect(store.getStatus().httpCount).toBe(0);
    expect(store.getStatus().wsFrameCount).toBe(0);
    expect(store.getStatus().nextWsSeq).toBe(1);
  });
});
