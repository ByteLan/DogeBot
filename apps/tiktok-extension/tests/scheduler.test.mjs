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
      return [{documentId: 'current', result: { kind: calls.kind || 'likes', hrefs: [...calls.links], automatic: true }}];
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

async function setupAPI(t, autoResume = false) {
  const env = await setup(t);
  const { run, calls } = env;
  const appId = 'cli_fixture';
  const messages = [];
  const row = i => ({ id: String(7345678901234567890n + BigInt(i)), author: 'author', title: '标题 ' + i, photo: i === 5 });
  const pages = { favorites: [row(1), row(2)], likes: [row(0), row(3)] };
  const requests = { likes: '/api/favorite/item_list/', favorites: '/api/user/collect/item_list/' };
  chrome.runtime.sendNativeMessage = async (_, req) => {
    if (req.type === 'groups') return { appId, appName: '模拟应用', bound: true, recipients: ['oc_demo'] };
    assert.equal(req.type, 'publish');
    messages.push(req.job);
    if (calls.failSend) throw Error('没有回执');
    return { appId, delivered: 1, skipped: 0 };
  };
  await run('switchChannel', { appId, revision: (await run('state')).revision });
  const revision = (await run('state')).revision;
  calls.polls = [];
  chrome.scripting.executeScript = async ({ func, args, world, target }) => {
    assert.equal(func.name, 'checkSessionList');
    assert.equal(world, 'ISOLATED');
    assert.equal(target.tabId, env.tab.id);
    const [owner, kind, action, request] = args;
    assert.equal(owner, 'demo');
    if (action === 'prepare' || action === 'restore') return [{ result: { expires: Date.now() + 120000 } }];
    if (action === 'collect') return [{ result: { requests } }];
    assert.equal(action, 'poll');
    assert.equal(request, requests[kind]);
    calls.polls.push(kind);
    await calls.read?.(kind);
    if (calls.failRead === kind) return [{ result: { error: '网络超时', transient: true } }];
    return [{ result: { kind, rows: pages[kind] } }];
  };
  const start = async () => {
    await run('prepareAPI', { revision });
    assert.equal((await run('state')).preparingAPI, true);
    await run('startAPI', { revision, authorize: true, autoResume });
  };
  await start();
  assert.deepEqual(messages, []);
  assert.equal((await run('state')).likes, 2);
  assert.equal((await run('state')).favorites, 2);
  return { ...env, pages, row, messages, start, revision };
}

test('同一标签页轮询两个接口，切换时只记录，两次同时检查和重复点赞均只发一次', async t => {
  const { calls, run, alarm, pages, row, messages, events } = await setupAPI(t);
  assert.equal((await run('state')).watch.likes.source, 'API');
  assert.doesNotMatch(JSON.stringify(await run('state')), /item_list|secUid/);
  await assert.rejects(run('scan'), /接口推送中/);
  pages.favorites.unshift(row(4), row(4));
  pages.likes.unshift(row(4), row(5));
  await Promise.all([alarm(), alarm()]);
  assert.deepEqual(messages.map(m => [m.kind, m.format, m.items.map(i => i.id)]), [
    ['favorites', 'link', [row(4).id]], ['likes', 'title', [row(5).id]]
  ]);
  assert.match(messages[1].items[0].url, /\/photo\//);
  pages.likes = [row(0), row(3), row(9)];
  await alarm();
  pages.likes = [row(5), row(6), row(0), row(3)];
  await alarm();
  await alarm();
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2].items.map(i => i.id), [row(6).id]);
  assert.equal((await run('state')).sent, 3);
  assert.equal(calls.refreshes, 0);
  assert.deepEqual(calls.requests, []);
  await events.close(3);
  await alarm();
  assert.equal((await run('state')).watch.likes.tabId, null);
  assert.equal((await run('state')).watch.favorites.tabId, null);
  assert.equal(messages.length, 3);
});

test('自动接续复用本人主页，拒绝其他账号和隐身页，保留中断期间新增和跨列表去重', async t => {
  const { tab, run, events, alarm, row, pages, messages } = await setupAPI(t, true);
  await events.close(3);
  tab.id = 8;
  chrome.tabs.query = async ({ url }) => {
    assert.ok(url.includes(page));
    return [{ ...tab, id: 4, incognito: true }, { ...tab, id: 5, url: page + '2' },
      { ...tab, id: 6, url: first }, tab];
  };
  chrome.tabs.create = vi.fn();
  pages.likes.unshift(row(6), row(4));
  pages.favorites.unshift(row(6));
  await Promise.all([alarm(), alarm()]);
  await alarm();
  assert.equal(chrome.tabs.create.mock.calls.length, 0);
  assert.deepEqual(messages.map(m => m.items.map(item => item.id)), [[row(6).id], [row(4).id]]);
  const state = await run('state');
  assert.equal(state.watch.likes.tabId, 8);
  assert.equal(state.watch.favorites.tabId, 8);
  assert.equal(state.watch.favorites.rounds, 2);
  assert.equal(state.sent, 2);
});

test('没有可用主页只补开一个后台页，加载完成和定时检查并发也只投递一次', async t => {
  const { tab, events, run, pages, row, alarm, messages } = await setupAPI(t, true);
  await events.close(3);
  chrome.tabs.query = async () => [];
  chrome.windows = { async getAll() { return [{ id: 1, incognito: true }, { id: 2 }]; } };
  chrome.tabs.create = vi.fn(async () => Object.assign(tab, { id: 9, status: 'loading' }));
  pages.likes.unshift(row(7));
  await Promise.all([alarm(), alarm()]);
  assert.deepEqual(chrome.tabs.create.mock.calls, [[{ active: false, url: page, windowId: 2 }]]);
  assert.equal(messages.length, 0);
  tab.status = 'complete';
  await Promise.all([events.change(9, { status: 'complete' }), alarm()]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].items[0].id, row(7).id);
  assert.equal((await run('state')).watch.likes.tabId, 9);
  await events.close(9);
  await run('stop');
  await alarm();
  assert.equal(chrome.tabs.create.mock.calls.length, 1);
  assert.deepEqual((await run('state')).watch, {});
  assert.equal((await run('state')).authorized, true);
});

test('旧页的迟到结果无效，权限撤销后不补开页面，只允许在本人主页接续', async t => {
  const { tab, calls, run, alarm, events, row, pages, messages, revision } = await setupAPI(t, true);
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  calls.read = () => { started.resolve(); return gate.promise; };
  pages.likes.unshift(row(7));
  const tick = alarm();
  await started.promise;
  await events.close(3);
  gate.resolve();
  await tick;
  chrome.permissions.contains = async () => false;
  chrome.tabs.query = vi.fn();
  await alarm();
  assert.equal(chrome.tabs.query.mock.calls.length, 0);
  assert.equal((await run('state')).autoResume, false);
  assert.equal(messages.length, 0);
  tab.id = 4;
  tab.url = page + 'other';
  await assert.rejects(run('resumeAPI', { revision, tabId: 4 }), /@demo/);
  tab.url = page;
  await run('resumeAPI', { revision, tabId: 4 });
  await alarm();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].items[0].id, row(7).id);
});

test('接续时任一列表失去交集就停发，不以新首屏覆盖原记录', async t => {
  const { tab, events, run, alarm, row, pages, messages } = await setupAPI(t, true);
  await events.close(3);
  tab.id = 7;
  chrome.tabs.query = async () => [tab];
  pages.favorites.unshift(row(7));
  pages.likes = [row(8)];
  await alarm();
  assert.equal(messages.length, 0);
  const state = await run('state');
  assert.equal(state.favorites, 2);
  assert.match(state.paused.likes, /交集/);
  assert.deepEqual(state.watch, {});
});

test('授权区分账号和应用，主动关闭后不能自动启动，清除后删除授权', async t => {
  const { run, alarm, messages, revision, events } = await setupAPI(t, true);
  await run('stop');
  await events.close(3);
  await alarm();
  assert.deepEqual((await run('state')).watch, {});
  assert.equal((await run('state')).authorized, true);
  await run('prepareAPI', { revision });
  await run('startAPI', { revision, autoResume: true });
  assert.equal((await run('state')).autoResume, true);
  const save = owner => run('setup', { owner, format: 'title', url: '', secret: '' });
  await save('other');
  assert.equal((await run('state')).authorized, false);
  assert.deepEqual((await run('state')).watch, {});
  await save('@Demo');
  assert.equal((await run('state')).authorized, true);
  chrome.runtime.sendNativeMessage = async (_, { appId }) => ({ appId, bound: true, recipients: ['oc_b'] });
  await run('switchChannel', { appId: 'cli_other', revision: (await run('state')).revision });
  assert.equal((await run('state')).authorized, false);
  const next = (await run('state')).revision;
  await run('prepareAPI', { revision: next });
  await assert.rejects(run('startAPI', { revision: next }), /确认此账号/);
  assert.equal(messages.length, 0);
  chrome.permissions.remove = vi.fn(async () => true);
  await run('clear');
  assert.deepEqual(await chrome.storage.local.get('apiGrant/demo/cli_fixture'), {});
});

test('准备超时自动续期，首次拉取失败后保留准备状态，成功后彻底清除草稿', async t => {
  const { run, calls, messages, revision } = await setupAPI(t);
  await run('stop');
  await run('prepareAPI', { revision });
  const { apiDraft } = await chrome.storage.session.get('apiDraft');
  await chrome.storage.session.set({ apiDraft: { ...apiDraft, expires: Date.now() - 1 } });
  assert.equal((await run('startAPI', { revision })).renewed, true);
  assert.equal((await run('state')).preparationExpired, false);
  calls.failRead = 'likes';
  await assert.rejects(run('startAPI', { revision }), /超时/);
  assert.equal((await run('state')).preparingAPI, true);
  calls.failRead = null;
  await run('startAPI', { revision });
  assert.equal((await run('state')).preparingAPI, false);
  assert.equal(messages.length, 0);
});

test('接口网络失败不推进记录，恢复后只推新增，失去交集同时暂停两份列表', async t => {
  const { calls, run, alarm, pages, row, messages } = await setupAPI(t);
  pages.likes.unshift(row(4));
  calls.failRead = 'favorites';
  await alarm();
  assert.equal((await run('state')).watch.likes.rounds, 0);
  assert.equal((await run('state')).likes, 2);
  calls.failRead = null;
  await alarm();
  assert.equal(messages.length, 1);
  pages.favorites.unshift(row(7));
  pages.likes = [row(8)];
  await alarm();
  assert.equal(messages.length, 1);
  assert.match((await run('state')).paused.likes, /交集/);
  assert.deepEqual((await run('state')).watch, {});
});

test('两个接口异常连续三轮时暂停，旧网页检查不会接管', async t => {
  const { calls, run, alarm, messages } = await setupAPI(t);
  calls.failRead = 'likes';
  for (let i = 1; i <= 3; i++) {
    await alarm();
    const { watch, paused } = await run('state');
    if (i < 3) assert.equal(watch.likes.rounds, 0);
    else {
      assert.deepEqual(watch, {});
      assert.match(paused.likes, /网络超时/);
      assert.equal(paused.likes, paused.favorites);
    }
  }
  calls.failRead = null;
  await alarm();
  assert.equal(calls.polls.length, 8);
  assert.equal(calls.refreshes, 0);
  assert.deepEqual(messages, []);
});

test('等待接口期间停止检查，迟到的结果不能发送或恢复任务', async t => {
  const { calls, run, alarm, pages, row, messages } = await setupAPI(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  calls.read = () => { started.resolve(); return gate.promise; };
  pages.likes.unshift(row(4));
  const tick = alarm();
  await started.promise;
  await run('stop');
  gate.resolve();
  await tick;
  assert.deepEqual(messages, []);
  assert.deepEqual((await run('state')).watch, {});
});

test('接口推送丢失回执后不自动重发，手动重试复用批次，重开时沿用记录', async t => {
  const { calls, run, alarm, pages, row, messages, start } = await setupAPI(t);
  calls.failSend = true;
  pages.likes.unshift(row(7));
  await alarm();
  await alarm();
  assert.equal(messages.length, 1);
  const { pending, watch } = await run('state');
  assert.deepEqual(watch, {});
  assert.equal(pending.batch, messages[0].batch);
  calls.failSend = false;
  await run('retry', { batch: pending.batch });
  assert.equal(messages[1].batch, pending.batch);
  await start();
  pages.favorites.unshift(row(7));
  await alarm();
  assert.equal(messages.length, 2);
  assert.equal((await run('state')).sent, 1);
});

test('应用切换保留记录并停表，分列表重新静默记录，查群与切换均不调用 Webhook', async t => {
  const { run, calls, preview, alarm } = await setup(t);
  const appId = 'cli_fixture';
  let groups = ['oc_a', 'oc_b'];
  const publications = [];
  chrome.runtime.sendNativeMessage = async (_, req) => {
    assert.equal(req.appId, appId);
    assert.doesNotMatch(JSON.stringify(req), /LOCAL-TEST-ONLY|secret|webhook/i);
    if (req.type === 'groups') return { appId, appName: '模拟应用', bound: true, recipients: groups };
    assert.equal(req.type, 'publish');
    publications.push(req.job);
    return { appId, delivered: groups.length, skipped: 0 };
  };
  await run('switchChannel', { appId, revision: (await run('state')).revision });
  const state = await run('state');
  assert.deepEqual(state.watch, {});
  assert.equal(state.likes, 1);
  await assert.rejects(run('test'), /只读/);
  await alarm();
  for (const kind of ['likes', 'favorites']) {
    calls.kind = kind;
    calls.links = [first];
    assert.equal((await run('scan', { kind })).status, 'first');
    await run('baseline', { kind, preview });
    calls.links.unshift(kind === 'likes' ? second : second.replace(/1$/, '2'));
    const scan = await run('scan', { kind });
    const args = { kind, format: 'title', revision: state.revision, count: 1,
      preview: scan.items.map(i => i.id), contents: scan.fresh.map(i => [i.url, i.title]) };
    groups = [];
    await assert.rejects(run('send', args), /没有加入/);
    assert.equal((await run('state')).pending, null);
    groups = ['oc_a', 'oc_b'];
    await run('send', args);
  }
  assert.deepEqual(publications.map(p => p.kind), ['likes', 'favorites']);
  assert.deepEqual(publications.map(p => p.format), ['link', 'link']);
  assert.deepEqual(publications[0].recipients, groups);
  assert.equal((await run('state')).sent, 2);
  assert.deepEqual(calls.requests, []);
  await run('switchChannel', { appId: null, revision: state.revision });
  assert.match((await run('state')).destination, /ONLY/);
});

test('自动推送按两个列表的并集去重，不吞掉重复项后面的新内容，双标签同轮只发送一次', async t => {
  const { run, calls, alarm } = await setup(t);
  const appId = 'cli_fixture';
  const published = [];
  const formats = [];
  chrome.runtime.sendNativeMessage = async (_, req) => {
    if (req.type === 'groups') return { appId, appName: '模拟应用', bound: true, recipients: ['oc_demo'] };
    published.push(req.job.items.map(i => i.url));
    formats.push(req.job.format);
    return { appId, delivered: 1, skipped: 0 };
  };
  await run('switchChannel', { appId, revision: (await run('state')).revision });
  const pages = { likes: [first], favorites: [second] };
  chrome.scripting.executeScript = async ({ target, args }) => {
    assert.equal(args[4], true);
    const kind = target.tabId === 3 ? 'likes' : 'favorites';
    return [{documentId: 'current', result: { kind, hrefs: [...pages[kind]], automatic: true }}];
  };
  for (const [kind, tabId] of [['likes', 3], ['favorites', 4]]) {
    const preview = [pages[kind][0].split('/').pop()];
    await run('baseline', { kind, tabId, preview });
    await run('watch', { kind, tabId, preview, refreshMinutes: 5 });
  }
  await alarm();
  assert.deepEqual(published, []);
  const photo = second.replace(/1$/, '2').replace('/video/', '/photo/');
  const third = second.replace(/1$/, '3');
  pages.likes.unshift(second, photo);
  pages.favorites.unshift(photo, third);
  await alarm();
  await alarm();
  assert.deepEqual(published, [[photo], [third]]);
  assert.deepEqual(formats, ['title', 'link']);
  pages.likes.unshift(third);
  pages.favorites.unshift(first);
  await alarm();
  assert.equal(published.length, 2);
  const state = await run('state');
  assert.equal(state.sent, 2);
  assert.deepEqual(Object.keys(state.watch), ['likes', 'favorites']);
  assert.deepEqual(calls.requests, []);
});

test('应用开启时静默纳入已加载的后续页，旧点赞改为收藏不会重发', async t => {
  const { run, preview, calls } = await setup(t);
  const appId = 'cli_fixture';
  chrome.runtime.sendNativeMessage = async (_, req) => {
    assert.equal(req.type, 'groups');
    return { appId, appName: '模拟应用', bound: true, recipients: ['oc_demo'] };
  };
  await run('switchChannel', { appId, revision: (await run('state')).revision });
  let history = [second, second, 'https://example.org/@bad/video/7345678901234567895'];
  chrome.scripting.executeScript = async ({ args }) => [{
    result: { kind: calls.kind || 'likes', hrefs: [...calls.links], automatic: true,
      olderHrefs: args[5] === 10000 && !calls.kind ? history : [] }
  }];
  assert.equal((await run('baseline', { preview })).recorded, 2);
  history = [second.replace(/1$/, '2').replace('/video/', '/photo/')];
  assert.equal((await run('scan')).items.length, 1);
  await run('watch', { preview, refreshMinutes: 5 });
  assert.equal((await run('state')).likes, 3);
  calls.kind = 'favorites';
  await run('baseline', { kind: calls.kind, preview });
  calls.links.unshift(...history, second);
  const result = await run('scan', { kind: calls.kind });
  assert.deepEqual(result.fresh, []);
  assert.equal((await run('state')).sent, 0);
  assert.deepEqual(calls.requests, []);
});

test('首次手动导入两份列表，逐张确认，锁群且不重复，结束后不启动检查', async t => {
  const { run, calls, tab } = await setup(t);
  chrome.tabs.query = async () => [tab];
  // chrome.storage serializes dictionaries, so key order is not preserved.
  const original = chrome.storage.session.get;
  chrome.storage.session.get = async key => JSON.parse(JSON.stringify(await original(key), (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value));
  const appId = 'cli_fixture', published = [];
  chrome.runtime.sendNativeMessage = async (_, req) => {
    if (req.type === 'groups') return { appId, appName: '样例', bound: true, recipients: ['oc_a', 'oc_b'] };
    published.push(req.job);
    return { appId, delivered: 1, skipped: 0 };
  };
  await run('switchChannel', { appId, revision: (await run('state')).revision });
  await assert.rejects(run('sharePreview', { kind: 'favorites' }), /收藏列表/);
  calls.kind = 'favorites';
  calls.links = Array.from({ length: 21 }, (_, i) => first.slice(0, -2) + String(i).padStart(2, '0'));
  for (let i = 0; i < 3; i++) {
    const kind = 'favorites';
    const { nonce, cards, count } = await run('sharePreview', { kind });
    assert.equal(count, 21 - i * 7);
    assert.equal(cards, 3 - i);
    if (i) await assert.rejects(run('shareCard', { kind, nonce, chat: 'oc_b' }), /预览/);
    const result = await run('shareCard', { kind, nonce, chat: 'oc_a' });
    assert.equal(result.sent, 7);
    await assert.rejects(run('shareCard', { kind, nonce, chat: 'oc_a' }));
  }
  assert.deepEqual(published.flatMap(p => p.items.map(item => item.url)), calls.links);
  assert.ok(published.every(p => p.kind === 'favorites' && p.recipients.join() === 'oc_a'));
  await assert.rejects(run('sharePreview', { kind: 'favorites' }));
  const state = await run('state');
  assert.equal(state.sent, 21);
  assert.equal(state.likes, 1);
  assert.deepEqual(state.shareKinds, ['likes']);
  calls.kind = 'likes';
  calls.links = Array.from({ length: 92 }, (_, i) =>
    first.slice(0, -2).replace('/video/', [69, 75].includes(i) ? '/photo/' : '/video/') + String(i).padStart(2, '0'));
  for (let i = 0; i < 10; i++) {
    const { nonce, cards } = await run('sharePreview', { kind: 'likes' });
    assert.equal(cards, 10 - i);
    await run('shareCard', { kind: 'likes', nonce, chat: 'oc_a' });
  }
  assert.deepEqual(published.filter(p => p.kind === 'likes').flatMap(p => p.items.map(item => item.url)), calls.links);
  assert.deepEqual((await run('state')).shareKinds, []);
  assert.deepEqual((await run('state')).watch, {});
  assert.equal((await run('state')).favorites, 21);
  assert.deepEqual(state.watch, {});
  assert.equal(calls.requests.length, 0);
});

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
