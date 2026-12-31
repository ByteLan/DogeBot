import { test } from 'vitest';
import assert from 'node:assert/strict';
import { appMessage, cardContent, publishJoined } from '../application/joined-groups.mjs';
import { localApplication } from '../native/application.mjs';

const config = { appId: 'cli_fixture', enabled: true, webhookActive: false, cutoverAt: 1000 };
const job = {
  batch: 'example-batch', createdAt: 1010, kind: 'likes',
  items: [{ title: '睡午觉', url: 'https://www.tiktok.com/@demo/video/7345678901234567890', imageKey: 'img_test_cover' }]
};
const group = { chat_id: 'oc_public', external: false, chat_status: 'normal', chat_mode: 'group' };
test('单条视频发纯文本分享链接，保留用户名中的点和下划线，回执重试不重复，图文与多条仍发卡片', async () => {
  const url = 'https://www.tiktok.com/@demo.cat_/video/7345678901234567890';
  const request = { ...job, format: 'link', items: [{ url }] };
  const service = mockService();
  await publishJoined(config, request, service);
  await publishJoined(config, request, service);
  assert.equal(service.sent.length, 1);
  assert.equal(service.sent[0].msg_type, 'text');
  assert.deepEqual(JSON.parse(service.sent[0].content), { text: url + '?is_from_webapp=1&sender_device=pc' });
  for (const invalid of [url + '?web_id=123', url.replace('/video/', '/photo/'), url.replace('www.tiktok.com', 'example.org')]) {
    assert.throws(() => appMessage({ ...request, items: [{ url: invalid }] }));
  }
  assert.equal(appMessage({ ...job, items: [...job.items, { url }] }).type, 'interactive');
  assert.equal(appMessage({ ...job, items: [{ url: url.replace('/video/', '/photo/') }] }).type, 'interactive');
});
test('应用模式的手动与自动发送均保留图文链接和封面，拒绝其他站点', () => {
  const url = job.items[0].url.replace('/video/', '/photo/');
  const photo = { ...job, manualImport: true, items: [{ ...job.items[0], url }] };
  const card = JSON.parse(cardContent(photo));
  assert.equal(card.card_link.url, url);
  assert.equal(card.body.elements[0].img_key, job.items[0].imageKey);
  assert.equal(JSON.parse(cardContent({ ...photo, kind: 'favorites', manualImport: false })).card_link.url, url);
  assert.throws(() => cardContent({ ...photo, items: [{ url: url.replace('www.tiktok.com', 'example.org') }] }));
});
test('本机绑定只用独立机器人身份，密钥仅走标准输入，已有配置不能覆盖', async () => {
  const { appId } = config;
  const profile = 'shiji-' + appId;
  const secret = 'fixture-only-123456';
  let bound = false;
  const run = (_, args, options) => {
    assert.ok(!args.join(' ').includes(secret));
    const json = value => ({ status: 0, stdout: JSON.stringify(value) });
    if (args[0] === 'profile' && args[1] === 'list') return json(bound ? [{ name: profile, appId }] : []);
    if (args[0] === 'profile' && args[1] === 'add') {
      assert.equal(options.input, secret + '\n');
      assert.ok(!args.includes('--use'));
      bound = true;
      return json({});
    }
    assert.deepEqual(args.slice(0, 2), ['--profile', profile]);
    if (args[2] === 'config') {
      assert.deepEqual(args.slice(3), ['strict-mode', 'bot']);
      return json({});
    }
    assert.equal(args[args.indexOf('--as') + 1], 'bot');
    if (args[2] === 'whoami') return json({ profile, appId, identity: 'bot', brand: 'feishu', available: true });
    assert.ok(args.includes('+chat-list'));
    return json({ ok: true, identity: 'bot', data: { chats: [group, { ...group, chat_id: 'oc_ext', external: true }], has_more: false } });
  };
  const app = localApplication({ appId, appName: '样例' }, run);
  assert.equal((await app.handle({ type: 'appInfo' })).bound, false);
  const result = await app.handle({type: 'bind', appId, secret});
  assert.deepEqual(result.recipients, [group.chat_id]);
  assert.ok(!JSON.stringify(result).includes(secret));
  await assert.rejects(app.handle({type: 'bind', appId, secret}));
  await assert.rejects(app.handle({type: 'groups', appId: 'cli_other'}));
});

test('无可投递群不能报成功，重试前已固定名单时不会扩大收件范围', async () => {
  const service = mockService();
  service.pages = [[]];
  await assert.rejects(publishJoined(config, job, service), /内部群/);
  service.pages = [[group, { ...group, chat_id: 'oc_new' }]];
  await publishJoined(config, { ...job, recipients: [group.chat_id] }, service);
  assert.deepEqual(service.sent.map(m => m.receive_id), [group.chat_id]);
});
function mockService() {
  const saved = new Map();
  const service = {
    sent: [], pages: [[group]], fails: new Set(), calls: 0,
    getBotIdentity: async appId => ({ appId, tenantAccessToken: 'fixture' }),
    load: async key => structuredClone(saved.get(key)),
    save: async (key, state) => saved.set(key, state),
    async fetch(url, options) {
      service.calls++;
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      assert.equal(new URL(url).origin, 'https://open.feishu.cn');
      if (options.method === 'GET') {
        const page = Number(new URL(url).searchParams.get('page_token') || 0);
        return Response.json({ code: 0, data: {
          items: service.pages[page], has_more: page + 1 < service.pages.length, page_token: String(page + 1)
        } });
      }
      assert.ok(url.endsWith('/messages?receive_id_type=chat_id'));
      const body = JSON.parse(options.body);
      service.sent.push(body);
      return Response.json(service.fails.has(body.receive_id) ? { code: 230002 } : { code: 0, data: { message_id: 'om_test' } });
    }
  };
  return service;
}

test('原渠道未停、未到切换时间或凭据属于其他应用时不会访问群或发送', async () => {
  const service = mockService();
  await assert.rejects(publishJoined({ ...config, enabled: false }, job, service));
  await assert.rejects(publishJoined({ ...config, webhookActive: true }, job, service));
  await assert.rejects(publishJoined(config, { ...job, createdAt: 400 }, service));
  service.getBotIdentity = async () => ({ appId: 'cli_other', tenantAccessToken: 'fixture' });
  await assert.rejects(publishJoined(config, job, service));
  assert.equal(service.calls, 0);
});

test('只发机器人加入的内部公开群和私有群，跨页去重，排除退出、外部、单聊和不明状态', async () => {
  const service = mockService();
  service.pages = [
    [{ ...group, chat_type: 'public' }, { ...group, chat_id: 'oc_external', external: true },
      { ...group, chat_id: 'oc_unknown', external: undefined }, { ...group, chat_id: 'oc_gone', chat_status: 'dissolved' }],
    [group, { ...group, chat_id: 'oc_private', chat_type: 'private' }, { ...group, chat_id: 'oc_dm', chat_mode: 'p2p' }]
  ];
  await publishJoined(config, job, service);
  await publishJoined(config, job, service);
  assert.deepEqual(service.sent.map(m => m.receive_id), ['oc_public', 'oc_private']);
  assert.notEqual(service.sent[0].uuid, service.sent[1].uuid);
  assert.equal(JSON.parse(service.sent[0].content).body.elements[0].img_key, 'img_test_cover');
  assert.doesNotMatch(service.sent[0].content, /fixture|tenantAccessToken/);
});

test('一个群失败不影响其他群，重试排除新加入和已退出群，下一批才包含新群', async () => {
  const service = mockService();
  service.pages = [[group, { ...group, chat_id: 'oc_left' }, { ...group, chat_id: 'oc_ok' }]];
  service.fails = new Set(['oc_public', 'oc_left']);
  await assert.rejects(publishJoined(config, job, service), /2 个群/);
  service.pages = [[group, { ...group, chat_id: 'oc_ok' }, { ...group, chat_id: 'oc_new' }]];
  service.fails.clear();
  const result = await publishJoined(config, job, service);
  assert.deepEqual(result.skipped, ['oc_left']);
  assert.deepEqual(service.sent.map(m => m.receive_id), ['oc_public', 'oc_left', 'oc_ok', 'oc_public']);
  assert.equal(service.sent[0].uuid, service.sent[3].uuid);
  await publishJoined(config, { ...job, kind: 'favorites', batch: 'next-batch' }, service);
  assert.deepEqual(service.sent.slice(-3).map(m => m.receive_id), ['oc_public', 'oc_ok', 'oc_new']);
});
