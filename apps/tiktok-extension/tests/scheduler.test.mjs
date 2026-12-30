import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { area } from './mock-storage.mjs';

const page = 'https://www.tiktok.com/@demo';
const first = 'https://www.tiktok.com/@author/video/7345678901234567890';
const second = first.replace(/0$/, '1');

async function setup(t) {
  const saved = globalThis.fetch;
  t.onTestFinished(() => { globalThis.fetch = saved; delete globalThis.chrome; });
  const events = {};
  const event = name => ({ addListener(fn) { events[name] = fn; } });
  const tab = { id: 3, url: page, active: false, status: 'complete' };
  const session = area();
  const calls = { refreshes: 0, requests: [], badge: '', links: [first] };
  const ui = 'chrome-extension://fixture/popup.html';
  globalThis.chrome = {
    storage: { local: area(), session },
    tabs: {
      async get() { return tab; },
      async reload(id) { assert.equal(id, 3); calls.refreshes++; },
      onRemoved: event('close'), onUpdated: event('change')
    },
    permissions: { async contains() { return true; } },
    scripting: { async executeScript({args, world, target}) {
      if (world === 'MAIN') {
        assert.deepEqual(target, { tabId: tab.id, documentIds: ['current'] });
        assert.deepEqual(args, ['likes']);
        return [{ result: calls.snapshot }];
      }
      if (args[2]) await calls.restore?.();
      return [{documentId: 'current', result: { kind: 'likes', hrefs: [...calls.links], automatic: true }}];
    } },
    alarms: { async create() {}, async clear() {}, async get() {}, onAlarm: event('time') },
    action: { async setBadgeBackgroundColor() {}, async setBadgeText({text}) { calls.badge = text; } },
    runtime: { id: 'fixture', getURL: () => ui, onMessage: event('message') }
  };
  globalThis.fetch = async (_, opts) => {
    calls.requests.push(JSON.parse(opts.body).content.text);
    return Response.json({code: 0});
  };
  vi.resetModules();
  await import('../extension/worker.js');
  const run = (action, args = {}) => new Promise((resolve, reject) => {
    events.message({ action, tabId: 3, kind: 'likes', ...args }, {url: ui}, reply =>
      reply.error ? reject(Error(reply.error)) : resolve(reply.data));
  });
  await run('setup', { owner: 'demo', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/LOCAL-TEST-ONLY', secret: '' });
  const preview = [first.split('/').pop()];
  await run('baseline', {preview});
  await run('watch', {preview, refreshMinutes: 5});
  const age = async updates => {
    const {watch} = await session.get('watch');
    Object.assign(watch.likes, updates);
    await session.set({watch});
  };
  const due = () => age({lastRefresh: Date.now() - 301000});
  const alarm = () => events.time({ name: 'check-visible-lists' });
  const complete = () => events.change(3, {status: 'complete'});
  return { tab, alarm, complete, calls, run, due, age, events, preview };
}

test('接口含尚未显示的新增时暂停自动推送，手动确认时再次核对链接', async t => {
  const { alarm, calls, run } = await setup(t);
  const { local } = chrome.storage;
  const { config } = await local.get('config');
  await local.set({ config: { ...config, network: true } });
  const third = first.replace(/0$/, '2');
  calls.links = [third];
  calls.snapshot = {
    owner: 'demo', kind: 'likes', transport: 'XHR', at: Date.now(),
    rows: [third, second, first].map(url => ({ id: url.split('/').pop(), author: 'author', title: 'preview only' }))
  };
  await alarm();
  assert.equal(calls.requests.length, 0);
  assert.match((await run('state')).paused.likes, /尚未在页面显示/);
  const { items, fresh, source } = await run('scan');
  assert.equal(source, 'XHR');
  const choice = { preview: items.map(item => item.id), previewUrls: items.map(item => item.url), count: fresh.length };
  calls.snapshot.rows[1].author = 'changed';
  await assert.rejects(run('send', choice), /链接已变化/);
  assert.equal(calls.requests.length, 0);
  calls.snapshot.rows[1].author = 'author';
  await run('send', choice);
  assert.deepEqual(calls.requests, [['TikTok · 新增点赞 2 条', third, second].join('\n')]);
});

test('刷新计时，前台、音频和加载中的标签页都不刷新，重复完成事件只发一次', async t => {
  const { tab, alarm, complete, calls, run, due } = await setup(t);
  await alarm();
  assert.equal(calls.refreshes, 0);
  await due();
  for (const [key, value] of [['active',true], ['audible',true], ['discarded',true], ['status','loading']]) {
    const original = tab[key];
    tab[key] = value;
    await alarm();
    assert.equal(calls.refreshes, 0);
    tab[key] = original;
  }
  await alarm();
  await alarm();
  assert.equal(calls.refreshes, 1);
  calls.links.unshift(second);
  await Promise.all([complete(), complete()]);
  await alarm();
  assert.equal(calls.requests.length, 1);
  assert.equal((await run('state')).sent, 1);
  assert.equal(calls.refreshes, 1);
});

test('恢复列表前只为正在刷新的同一后台标签页放行，切到前台和停止后拒绝', async t => {
  const { tab, events, due, alarm, run } = await setup(t);
  const check = (sender = {}, kind = 'likes') => new Promise(resolve => {
    events.message({ action: 'checkRefresh', kind }, { tab, id: 'fixture', frameId: 0, url: page, ...sender }, resolve);
  });
  assert.equal(await check(), false);
  await due();
  await alarm();
  assert.equal(await check(), true);
  assert.equal(await check({ tab: { id: 7 } }), false);
  assert.equal(await check({ id: 'other' }), false);
  assert.equal(await check({ frameId: 2 }), false);
  assert.equal(await check({ url: page + '2' }), false);
  assert.equal(await check({}, 'favorites'), false);
  tab.active = true;
  assert.equal(await check(), false);
  tab.active = false;
  await run('stop');
  assert.equal(await check(), false);
});

test('正在恢复页面时点击停止，旧任务不会发送', async t => {
  const { due, alarm, complete, calls, run } = await setup(t);
  await due();
  await alarm();
  calls.links.unshift(second);
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  calls.restore = () => { started.resolve(); return gate.promise; };
  const pending = complete();
  await started.promise;
  await run('stop');
  gate.resolve();
  await pending;
  assert.equal(calls.requests.length, 0);
  assert.deepEqual((await run('state')).watch, {});
});

test('切到其他账号后暂停并显示原因', async t => {
  const { tab, alarm, calls, run, due } = await setup(t);
  await due();
  tab.url = 'https://www.tiktok.com/@other';
  await alarm();
  assert.equal(calls.refreshes, 0);
  assert.equal(calls.requests.length, 0);
  assert.equal(calls.badge, '!');
  assert.match((await run('state')).paused.likes, /@demo/);
});

test('页面过期后丢弃迟到的结果', async t => {
  const { age, alarm, calls, run, complete } = await setup(t);
  await age({ refreshingAt: Date.now() - 46000 });
  await alarm();
  calls.links.unshift(second);
  await complete();
  assert.equal(calls.requests.length, 0);
  assert.match((await run('state')).paused.likes, /超时/);
});

test('禁止非法刷新间隔，测试消息不含个人信息和历史链接', async t => {
  const { calls, run, preview, events } = await setup(t);
  await assert.rejects(run('watch', {preview, refreshMinutes: 0.1}), /间隔/);
  await run('test');
  assert.equal(calls.requests.length, 1);
  assert.doesNotMatch(calls.requests[0], /demo|@|https:/);
  assert.equal((await run('state')).sent, 0);
  await events.close(3);
  assert.match((await run('state')).paused.likes, /关闭/);
  assert.deepEqual((await run('state')).watch, {});
});
