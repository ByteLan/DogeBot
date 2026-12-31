import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, test, vi } from 'vitest';
import { readSnapshot, selectList, setNetworkMode, tiktokPermission } from '../extension/network.mjs';
import { checkSessionList } from '../extension/session-check.mjs';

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

test('手动验证只向当前列表的同源首页发送一次全新请求，既不依赖 DOM 也不复制凭据', async t => {
  t.onTestFinished(() => vi.unstubAllGlobals());
  const entries = [saved + '&count=16&secUid=demo-id&signature=private&device_id=123&msToken=random',
    '/api/collect/item_list/?cursor=16', '/api/collect/item_list/?collectionId=2',
    'https://example.org' + saved, '/api/favorite/item_list/?cursor=0']
    .map(path => ({ name: new URL(path, page).href, initiatorType: 'fetch' }));
  const send = vi.fn(async () => response(body()));
  vi.stubGlobal('location', new URL(page));
  vi.stubGlobal('performance', { getEntriesByType: () => entries });
  vi.stubGlobal('fetch', send);
  expect((await checkSessionList('someone', 'favorites')).error).toMatch(/不匹配/);
  expect(send).not.toHaveBeenCalled();
  expect(await checkSessionList('demo', 'favorites')).toEqual({ kind: 'favorites', ids: [id] });
  expect(send).toHaveBeenCalledExactlyOnceWith('https://www.tiktok.com/api/collect/item_list/?secUid=demo-id&count=16&cursor=0',
    expect.objectContaining({ credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store' }));
  send.mockResolvedValueOnce(new Response(''));
  expect((await checkSessionList('demo', 'likes')).error).toBeTruthy();
  send.mockResolvedValueOnce(Response.json({ ...body(), statusCode: 12 }));
  expect((await checkSessionList('demo', 'likes')).error).toBeTruthy();
  entries.push({ ...entries[0], name: entries[0].name.replace('demo-id', 'other-id') });
  expect((await checkSessionList('demo', 'favorites')).error).toMatch(/多个/);
  expect(send).toHaveBeenCalledTimes(3);
});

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

test('独立页面先观察一次列表加载，再由第二次点击发起只读验证，不修改网页缓存', async t => {
  vi.useFakeTimers();
  t.onTestFinished(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  let update;
  const disconnect = vi.fn();
  vi.stubGlobal('location', new URL(page));
  vi.stubGlobal('PerformanceObserver', class {
    constructor(cb) { update = cb; }
    observe({ type }) { expect(type).toBe('resource'); }
    disconnect = disconnect;
  });
  const send = vi.fn(async () => response(body()));
  vi.stubGlobal('fetch', send);
  expect((await checkSessionList('demo', null)).prompt).toBeTruthy();
  const entry = { name: new URL('/api/favorite/item_list/?cursor=0', page).href, initiatorType: 'xmlhttprequest' };
  update({ getEntries: () => [{ ...entry, name: new URL('/api/post/item_list/', page).href }, entry] });
  expect(disconnect).toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(await checkSessionList('demo', null)).toEqual({ kind: 'likes', ids: [id] });
  expect(send).toHaveBeenCalledOnce();
  expect((await checkSessionList('demo', null)).prompt).toBeTruthy();
  update({ getEntries: () => [entry] });
  vi.advanceTimersByTime(120000);
  expect((await checkSessionList('demo', null)).prompt).toBeTruthy();
  vi.advanceTimersByTime(120000);
  expect(send).toHaveBeenCalledOnce();
});

test('两个已绑定的接口只用同源参数轮询，不读取 DOM、缓存记录、签名和设备标识', async t => {
  vi.useFakeTimers();
  t.onTestFinished(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  let update;
  vi.stubGlobal('location', new URL(page));
  vi.stubGlobal('PerformanceObserver', class {
    constructor(cb) { update = cb; }
    observe() {}
    disconnect() {}
  });
  const send = vi.fn(async () => Response.json({ statusCode: 0, itemList: [
    { ...body().itemList[0], video: { cover: 'https://p16-common-sign.tiktokcdn.com/video.jpg' } },
    { id: id + '2', author: { uniqueId: 'example' }, imagePost: { images: [{ imageURL: { urlList: ['photo'] } }] } }
  ] }));
  vi.stubGlobal('fetch', send);
  const entry = (path, user = 'acct') => ({
    name: new URL(path + '?secUid=' + user + '&cursor=0&msToken=redacted&device_id=redacted&count=16', page).href,
    initiatorType: 'fetch'
  });
  const likes = '/api/favorite/item_list/';
  const favorites = '/api/user/collect/item_list/';
  await checkSessionList('demo', null, 'prepare');
  update({ getEntries: () => [entry(likes), entry(favorites, 'other')] });
  expect((await checkSessionList('demo', null, 'collect')).error).toMatch(/不一致/);
  await checkSessionList('demo', null, 'prepare');
  update({ getEntries: () => [entry(likes), entry('/api/post/item_list/')] });
  expect((await checkSessionList('demo', null, 'collect')).error).toMatch(/收藏/);
  update({ getEntries: () => [entry(favorites)] });
  const { requests } = await checkSessionList('demo', null, 'collect');
  expect(JSON.stringify(requests)).not.toMatch(/redacted|device_id|msToken/);
  expect(send).not.toHaveBeenCalled();
  for (const bad of [requests.likes, requests.favorites + '&extra=1', requests.favorites.replace('tiktok.com', 'example.org')]) {
    expect((await checkSessionList('demo', 'favorites', 'poll', bad)).error).toBeTruthy();
  }
  expect(send).not.toHaveBeenCalled();
  for (const kind of ['favorites', 'likes']) {
    const { rows } = await checkSessionList('demo', kind, 'poll', requests[kind]);
    expect(rows[0]).toMatchObject({ id, author: 'author', photo: false, cover: 'https://p16-common-sign.tiktokcdn.com/video.jpg' });
    expect(rows[1]).toMatchObject({ id: id + '2', author: 'example', photo: true, cover: 'photo' });
    expect(JSON.stringify(rows)).not.toContain('private');
  }
  expect(send).toHaveBeenCalledTimes(2);
  location.pathname = '/@someone';
  expect((await checkSessionList('demo', 'likes', 'poll', requests.likes)).error).toMatch(/不匹配/);
  expect(send).toHaveBeenCalledTimes(2);
});

test('准备时刷新个人主页，找回本次准备后的首屏请求，缺失时自动继续观察', async t => {
  vi.useFakeTimers();
  const pair = Symbol.for('dogebot.session-pair.v1');
  t.onTestFinished(() => {
    globalThis[pair]?.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const resource = (path, time = 2000, user = 'demo') => ({
    initiatorType: 'fetch', startTime: time,
    name: new URL(path + '&secUid=' + user + '&device_id=drop&msToken=private', page).href
  });
  const like = '/api/favorite/item_list/?cursor=0';
  const entries = [resource(saved), resource(like, 1, 'other'), resource(like + '&cursor=9')];
  let update;
  vi.stubGlobal('location', new URL(page));
  vi.stubGlobal('performance', { timeOrigin: Date.now() - 1000, getEntriesByType: () => entries });
  vi.stubGlobal('PerformanceObserver', class {
    constructor(cb) { update = cb; }
    observe() {}
    disconnect() {}
  });
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  const { expires } = await checkSessionList('demo', null, 'prepare');
  globalThis[pair].stop();
  vi.advanceTimersByTime(3000);
  const collect = () => checkSessionList('demo', null, 'collect', expires);
  expect((await collect()).error).toMatch(/等待已赞/);
  update({ getEntries: () => [resource(like)] });
  const { requests } = await collect();
  expect(requests.likes).toContain('secUid=demo');
  expect(JSON.stringify(requests)).not.toMatch(/device_id|msToken|other/);
  globalThis[pair].stop();
  entries.push(resource(like));
  expect((await collect()).requests).toEqual(requests);
  globalThis[pair].stop();
  entries.push(resource(like, 2500, 'other'));
  expect((await collect()).conflict).toBe(true);
  vi.advanceTimersByTime(120000);
  expect((await collect()).expired).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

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
