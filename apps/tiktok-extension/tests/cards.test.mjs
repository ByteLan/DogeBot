import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { videoTitle } from '../extension/cards.mjs';
import { payload } from '../extension/core.mjs';
import { checkUploader, coverPermission, coverURL, prepareItems } from '../extension/covers.mjs';

const id = '7345678901234567890';
const item = { id, url: 'https://www.tiktok.com/@creator/video/' + id };
const cover = 'https://p16-common-sign.tiktokcdn.com/thumbnail.avif?temporary=1';

test('优先使用原文，清理配乐和尾部话题，空标题回退到话题或作者', () => {
  assert.equal(videoTitle({ ...item, title: ' 猫の日 💛 #cat #ねこ ' }, 'other'), '猫の日 💛');
  assert.equal(videoTitle(item, '作者 使用 某人的 原声 创作的 午后小猫 #猫'), '午后小猫');
  assert.equal(videoTitle(item, 'Cat nap created by User with Original Sound'), 'Cat nap');
  assert.equal(videoTitle(item, '#小猫 #cat'), '小猫');
  assert.equal(videoTitle(item), '@creator 的视频');
  assert.equal(videoTitle(item, '🐾'.repeat(91)), '🐾'.repeat(79) + '…');
});

test('标题作为纯文本，单条可点整张卡片，多条分别链接并支持签名', async () => {
  const title = '[示例](https://example.invalid/)';
  const titled = await prepareItems([{ ...item, title, cover }], 'title');
  assert.deepEqual(titled, [{ ...item, title }]);
  assert.deepEqual(await prepareItems(titled, 'text'), [item]);
  const single = await payload('favorites', titled, '', 0, 'title');
  assert.equal(single.msg_type, 'interactive');
  assert.equal(single.card.card_link.url, item.url);
  assert.equal(single.card.body.elements[0].text.tag, 'plain_text');
  assert.equal(single.card.body.elements[0].text.content, title);
  const other = { id: id + '1', url: item.url + '1', title: '第二条', imageKey: 'img_mock_image' };
  const job = await payload('likes', [...titled, other], 'mock-secret', 1700000000000, 'cover');
  assert.equal(job.sign, (await payload('likes', [item], 'mock-secret', 1700000000000)).sign);
  assert.equal(job.card.card_link, undefined);
  const elements = job.card.body.elements;
  assert.deepEqual(elements.filter(e => e.tag === 'img').map(e => e.img_key), [other.imageKey]);
  const lines = elements.filter(e => e.tag === 'column_set');
  assert.deepEqual(lines.map(e => e.columns[1].elements[0].content), [item, other].map(i => '[在 TikTok 打开 ↗](' + i.url + ')'));
  assert.equal(lines[0].columns[0].elements[0].text.content, '@creator · 点赞');
  assert.equal((await payload('test', [], '', 0, 'cover')).msg_type, 'text');
});

test('封面地址严格限定两个 HTTPS 来源，拒绝附带用户信息或端口的地址', () => {
  for (const src of [cover, cover.replace('p16-', 'p19-')]) assert.equal(coverURL(src), src);
  for (const src of [null, 'data:image/png;base64,AA==', cover.replace('https:', 'http:'),
    cover.replace('//', '//user@'), cover.replace('.com/', '.com.example/'), cover.replace('.com/', '.com:8888/'),
    cover + '#frag', cover + 'x'.repeat(4096)]) assert.equal(coverURL(src), undefined);
});

test('未授权、封面缺失和封面获取失败分别处理，日志和待发消息不含签名地址', async t => {
  t.onTestFinished(() => vi.unstubAllGlobals());
  const request = vi.fn(async () => new Response('invalid', { headers: { 'content-type': 'text/html' } }));
  vi.stubGlobal('fetch', request);
  const permissions = { contains: vi.fn(async () => false) };
  vi.stubGlobal('chrome', { permissions, runtime: { sendNativeMessage: async () => ({ ready: false }) } });
  await assert.rejects(checkUploader(), /授权/);
  await assert.rejects(prepareItems([{ ...item, cover }], 'cover'), /授权/);
  permissions.contains.mockResolvedValue(true);
  await assert.rejects(checkUploader(), /未连接/);
  assert.deepEqual(permissions.contains.mock.calls[0][0], coverPermission);
  const batch = await prepareItems([{ ...item, cover: 'https://example.invalid/no.png' }], 'cover');
  assert.deepEqual(batch, [{ ...item, title: '@creator 的视频' }]);
  assert.equal(request.mock.calls.length, 0);
  await assert.rejects(prepareItems([{ ...item, cover }], 'cover'), /^Error: 无法读取封面，请刷新列表后重新检查。$/);
  const [url, options] = request.mock.calls[0];
  assert.equal(url, cover);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.referrerPolicy, 'no-referrer');
});
