import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, test, vi } from 'vitest';
import { readSnapshot, selectList, setNetworkMode, tiktokPermission } from '../extension/network.mjs';

const hook = readFileSync(new URL('../extension/list-hook.js', import.meta.url), 'utf8');
const slot = Symbol.for('dogebot.tiktok.lists.v1');
const page = 'https://www.tiktok.com/@demo';
const saved = '/api/collect/item_list/?cursor=0';
const id = '7333333333333333333';
const row = { id, author: 'author', title: ' hello\nworld ' };
const data = { kind: 'favorites', automatic: true };
const visible = [{ id, url: 'https://www.tiktok.com/@author/video/' + id }];
const snapshot = { owner: 'demo', kind: 'favorites', transport: 'Fetch', at: 10000, rows: [row] };
const body = (videoId = id) => ({
  statusCode: 0, itemList: [{ id: videoId, author: { uniqueId: 'author' }, desc: row.title, extra: 'private' }]
});

function response(json, path = saved, status = 200) {
  const result = Response.json(json, { status });
  Object.defineProperty(result, 'url', { value: new URL(path, page).href });
  return result;
}

function fixture(fetch, href = page) {
  const location = new URL(href);
  const window = { fetch };
  const XMLHttpRequest = class { open() {} };
  const open = XMLHttpRequest.prototype.open;
  const timers = [];
  runInNewContext(hook, {
    window, location, XMLHttpRequest, URL, TextDecoder,
    setTimeout(fn, delay) { timers.push({ fn, delay }); }
  });
  return { window, location, bridge: window[slot], timers, XMLHttpRequest, open };
}

test('读取副本，保留原始 Promise 和页面响应，只把视频摘要存入临时缓存', async () => {
  const items = body();
  items.itemList.push({ ...items.itemList[0], imagePost: {} }, { id: Number(id) });
  const request = Promise.resolve(response(items));
  const original = vi.fn(() => request);
  const { window, bridge, timers, XMLHttpRequest, open } = fixture(original);
  const promise = window.fetch(new Request(new URL(saved, page)));
  expect(promise).toBe(request);
  expect(await (await promise).json()).toEqual(items);
  await vi.waitFor(() => expect(bridge.read('favorites')?.rows).toEqual([row]));
  expect(original).toHaveBeenCalledTimes(1);
  expect(timers[0].delay).toBe(120000);
  timers[0].fn();
  expect(bridge.read('favorites')).toBeUndefined();
  bridge.stop();
  expect(window.fetch).toBe(original);
  expect(XMLHttpRequest.prototype.open).toBe(open);
  expect(window[slot]).toBeUndefined();
});

test('只处理当前主页的同源首屏 GET 请求，忽略其他账号、作品、推荐、翻页和指定合集', async () => {
  const original = vi.fn(async path => response(body(), path));
  expect(fixture(original, 'https://www.tiktok.com/').bridge).toBeUndefined();
  const { window, bridge, location } = fixture(original);
  for (const path of ['https://other.invalid' + saved, '/api/post/item_list/', '/api/recommend/item_list/',
    saved + '&cursor=20', saved + '&max_cursor=1', saved + '&offset=15', saved + '&collectionId=1']) {
    const result = await window.fetch(path);
    expect(result.bodyUsed).toBe(false);
  }
  await window.fetch(saved, { method: 'POST' });
  location.pathname = '/@other';
  await window.fetch(saved);
  location.pathname = '/@demo';
  await new Promise(resolve => setImmediate(resolve));
  expect(bridge.read('favorites')).toBeUndefined();
  expect(bridge.read('likes')).toBeUndefined();
});

test('新请求优先，迟到的旧响应不能覆盖结果，错误响应使旧缓存失效', async () => {
  const older = Promise.withResolvers();
  const requests = [older.promise, response(body(id + '2')), response({ ...body(), statusCode: 1 }),
    response({ videos: body().itemList }), response(body(), saved, 503)];
  const { window, bridge } = fixture(() => Promise.resolve(requests.shift()));
  const slow = window.fetch(saved);
  await window.fetch(saved);
  await vi.waitFor(() => expect(bridge.read('favorites')?.rows[0].id).toBe(id + '2'));
  older.resolve(response(body()));
  await (await slow).json();
  await new Promise(resolve => setImmediate(resolve));
  expect(bridge.read('favorites').rows[0].id).toBe(id + '2');
  while (requests.length) {
    await window.fetch(saved);
    await new Promise(resolve => setImmediate(resolve));
    expect(bridge.read('favorites')).toBeUndefined();
  }
});

test('账号、列表、链接、结构、时间或长度不符时保留原网页链接', () => {
  for (const changes of [
    { owner: 'other' }, { kind: 'likes' }, { at: 10001 }, { transport: 'HTML' },
    { rows: [{ ...row, author: null }] }, { rows: [{ ...row, id: Number(id) }] },
    { rows: [{ ...row, author: 'someone' }] }, { rows: [{ ...row, author: 'a/?' }] },
    { rows: Array(151).fill(row) }, { rows: [] }
  ]) {
    const result = selectList(data, visible, { ...snapshot, ...changes }, 'demo', 10000);
    expect(result.source).toBe('DOM');
    expect(result.items).toEqual(visible);
  }
  expect(selectList(data, visible, snapshot, 'demo', 130000).source).toBe('DOM');
});

test('仅响应中有链接时可以手动预览，自动推送必须有网页佐证', () => {
  const result = selectList(data, [], snapshot, 'demo', 10000);
  expect(result.automatic).toBe(false);
  expect(result.items).toEqual([{ ...visible[0], title: 'hello world' }]);
  const partial = { ...snapshot, rows: [row, row, { ...row, id: id + '2' }] };
  const verified = selectList(data, visible, partial, 'demo', 10000);
  expect(verified.automatic).toBe(true);
  expect(verified.items).toHaveLength(2);
  expect(verified.verifiedCount).toBe(1);
  expect(selectList({ ...data, automatic: false }, visible, snapshot, 'demo', 10000).automatic).toBe(false);
});

test('拒绝或撤销权限后不能注册或读取响应，切换账号时只更新目标主页', async t => {
  t.onTestFinished(() => vi.unstubAllGlobals());
  const permission = vi.fn(async () => false);
  const scripting = {
    getRegisteredContentScripts: async () => [{ id: 'dogebot-tiktok-lists' }],
    updateContentScripts: vi.fn(), executeScript: vi.fn()
  };
  vi.stubGlobal('chrome', { permissions: { contains: permission }, scripting, tabs: { query: async () => [] } });
  await expect(setNetworkMode(null, 'demo')).rejects.toThrow(/权限/);
  expect(await readSnapshot(1, 'demo-doc', 'likes')).toBeNull();
  expect(permission).toHaveBeenCalledWith(tiktokPermission);
  expect(scripting.executeScript).not.toHaveBeenCalled();
  expect(scripting.updateContentScripts).not.toHaveBeenCalled();
  permission.mockResolvedValue(true);
  await setNetworkMode('demo', 'next');
  const [registration] = scripting.updateContentScripts.mock.calls[0][0];
  expect(registration.matches.every(pattern => pattern.startsWith('https://www.tiktok.com/@next'))).toBe(true);
});
