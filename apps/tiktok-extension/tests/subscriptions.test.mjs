import { test } from 'vitest';
import assert from 'node:assert/strict';
import { publishJoined } from '../application/joined-groups.mjs';

const config = { appId: 'cli_fixture', enabled: true, webhookActive: false, cutoverAt: 1000 };
const job = {
  batch: 'example-batch', createdAt: 1010, kind: 'likes',
  items: [{ title: '睡午觉', url: 'https://www.tiktok.com/@demo/video/7345678901234567890', imageKey: 'img_test_cover' }]
};
const group = { chat_id: 'oc_public', external: false, chat_status: 'normal', chat_mode: 'group' };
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
