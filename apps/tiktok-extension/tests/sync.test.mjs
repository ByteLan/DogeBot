import { area } from './mock-storage.mjs';
import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compare, deliver, payload, profileOwner, videoLinks, webhookURL } from '../extension/core.mjs';

const id = '7345678901234567890';
const link = 'https://www.tiktok.com/@creator/video/' + id;
const first = videoLinks([link]);
const hooks = ['https://open.feishu.cn/open-apis/bot/v2/hook/FAKE-FOR-TEST',
  'https://open.larksuite.com/open-apis/bot/v2/hook/FAKE-FOR-TEST',
  'https://open.larkoffice.com/open-apis/bot/v2/hook/FAKE-FOR-TEST'];

test('只保留 TikTok 视频直链，字符串 ID 去重，去掉查询参数和片段', () => {
  const items = videoLinks([link, link + '/?tracking=99#ref', link.replace('www.tiktok.com', 'tiktok.example'),
    link.replace('video', 'photo'), '/@c/video/123', 'https://invalid.example/?url=' + link,
    link.replace('https', 'http'), link + '/other']);
  assert.deepEqual(items, [{ id, url: link }]);
});
test('限定到个人主页，拒绝其他域、推荐页和单个视频', () => {
  assert.equal(profileOwner('https://www.tiktok.com/@my.Name/?lang=zh'), 'my.name');
  for (const url of ['https://www.tiktok.com.evil.example/@you', 'https://www.tiktok.com/', link]) {
    assert.throws(() => profileOwner(url));
  }
});
test('首次静默，旧内容翻页不推，无交集及空列表停止', () => {
  const old = videoLinks([link.replace(id, '7311111111111111111')]);
  assert.equal(compare([], first).status, 'first');
  assert.deepEqual(compare([id], [...first, ...old]), { status: 'ok', fresh: [] });
  assert.equal(compare([id], old).status, 'gap');
  assert.throws(() => compare([id], []));
  assert.deepEqual(compare([old[0].id], [...first, ...old]).fresh, first);
});
test('超过 10 项新增时不自动批量推送', () => {
  const fresh = Array.from({ length: 11 }, (_, i) => ({ id: String(i) }));
  assert.equal(compare([id], [...fresh, ...first]).status, 'many');
});
test('仅允许官方的飞书、Lark 群 Webhook 路径', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  for (const url of hooks) {
    assert.equal(webhookURL(url), url);
    assert.ok(manifest.host_permissions.includes(new URL(url).origin + '/*'));
    for (const bad of [url.replace('https:', 'http:'), url + '?forward=1',
      url.replace('/open-apis/', '.example/open-apis/'), url.replace('hook/', 'hook/../')]) {
      assert.throws(() => webhookURL(bad));
    }
  }
});
test('签名与 Node 标准 HMAC 实现一致，未配置签名时仅有文本', async () => {
  const body = await payload('likes', first, 'mock-secret', 1700000000000);
  assert.equal(body.sign, createHmac('sha256', '1700000000\nmock-secret').update('').digest('base64'));
  assert.equal(body.timestamp, '1700000000');
  assert.equal(body.content.text, 'TikTok · 新增点赞 1 条\n' + link);
  assert.equal((await payload('favorites', first, '')).sign, undefined);
});
test('HTTP 成功不代表推送成功，拒绝异常响应', async () => {
  const job = { kind: 'likes', items: first };
  for (const req of [() => Response.json({code: 19021, StatusCode: 0}), () => Response.json({}),
    () => new Response('err'), () => new Response('', {status: 429}), () => { throw Error('offline'); }]) {
    await assert.rejects(deliver({url: hooks[1]}, job, req));
  }
  for (const reply of [{ code: 0 }, { StatusCode: 0 }]) {
    await deliver({url: hooks[0]}, job, (_, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      return Response.json(reply);
    });
  }
});

test('模拟扩展后台，检查重试、并发去重、取消和更换接收群', async t => {
  const original = globalThis.fetch;
  t.onTestFinished(() => { globalThis.fetch = original; delete globalThis.chrome; });
  let incoming;
  let kind = 'favorites';
  let hrefs = [link];
  const ui = 'chrome-extension://test/popup.html';
  globalThis.chrome = {
    runtime: { getURL: () => ui, onMessage: {addListener(fn) { incoming = fn; } } },
    alarms: { async create() {}, async clear() {}, async get() {}, onAlarm: {addListener() {}} },
    action: {async setBadgeBackgroundColor() {}, async setBadgeText() {}},
    storage: { local: area(), session: area() },
    permissions: { remove: vi.fn(async () => true) },
    tabs: { async get() { return { url: 'https://www.tiktok.com/@demo' }; }, onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    scripting: { async executeScript() { return [{result: { hrefs, kind, automatic: true }}]; } }
  };
  const sent = [];
  let code = 0;
  globalThis.fetch = async (url, options) => {
    assert.ok(hooks.includes(url));
    sent.push(JSON.parse(options.body).content.text);
    return Response.json({ code });
  };
  vi.resetModules();
  await import('../extension/worker.js');
  const run = (action, args = {}) => new Promise((resolve, reject) => {
    incoming({action, tabId: 3, ...args}, { url: ui }, reply =>
      reply.error ? reject(Error(reply.error)) : resolve(reply.data));
  });
  const view = async () => {
    const {items, fresh} = await run('scan');
    return { kind, preview: items.map(x => x.id), count: fresh.length };
  };
  const setup = url => run('setup', { owner: '@demo', url, secret: '' });
  await run('setup', { owner: '@demo', url: hooks[2], secret: 'mock-secret' });
  const configured = await run('state');
  assert.equal(configured.destination, '飞书 ····TEST');
  assert.equal(configured.signed, true);
  assert.equal(sent.length, 0);
  await setup(hooks[0]);
  await run('baseline', await view());
  assert.equal(sent.length, 0);
  await run('watch', await view());
  hrefs.unshift(link.replace(id, '7345678901234567891'));
  await Promise.all([run('tick', {kind}), run('tick', {kind})]);
  assert.equal(sent.length, 1);
  assert.equal((await run('state')).sent, 1);
  assert.equal((await run('state')).favorites, 2);
  assert.equal((await run('state')).likes, 0);
  const known = hrefs;
  hrefs = [link.replace(id, '7411111111111111111')];
  await assert.rejects(run('tick', {kind}), /已停止自动推送/);
  assert.deepEqual((await run('state')).watch, {});
  assert.equal(sent.length, 1);
  hrefs = known;
  await run('watch', await view());
  const before = await view();
  hrefs.unshift(link.replace(id, '7345678901234567892'));
  await assert.rejects(run('send', before), /列表已变化/);
  code = 19021;
  await assert.rejects(run('tick', {kind}), /19021/);
  const paused = await run('state');
  assert.deepEqual(paused.watch, {});
  assert.equal(paused.favorites, 2);
  assert.equal(paused.pending.items.length, 1);
  await assert.rejects(setup(hooks[1]), /待发送/);
  code = 0;
  await run('retry', paused.pending);
  assert.equal(sent[1], sent[2]);
  assert.equal((await run('state')).sent, 2);
  assert.equal((await run('state')).pending, null);
  await assert.rejects(run('retry', paused.pending));
  await setup(hooks[1]);
  assert.equal((await run('state')).favorites, 0);
  kind = 'likes';
  await run('baseline', await view());
  await run('watch', await view());
  await run('stop');
  hrefs.unshift(link.replace(id, '7345678901234567893'));
  await run('tick', {kind});
  assert.equal(sent.length, 3);
  await run('clear');
  assert.deepEqual(chrome.permissions.remove.mock.calls, [[{ origins: ['https://www.tiktok.com/*'] }]]);
  assert.equal((await run('state')).owner, undefined);
});
