// Runs in Node, using a host-side tenant token or a pinned, bot-only CLI profile.
import { createHash } from 'node:crypto';
import { names, videoLinks, singleVideoLink, batchLimit } from '../extension/core.mjs';
import { videoCard, videoTitle } from '../extension/cards.mjs';

const base = 'https://open.feishu.cn/open-apis/im/v1/';

async function request(api, path, body) {
  const response = await api.fetch(base + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit',
    signal: AbortSignal.timeout(12000),
    headers: { Authorization: 'Bearer ' + api.token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  if (!response.ok) throw Error('飞书请求失败，请核对投递记录。');
  const reply = await response.json();
  if (reply.code !== 0 || !reply.data) throw Error('飞书未确认成功，请检查应用权限和回执。');
  return reply.data;
}

export async function joinedGroups(api) {
  const groups = new Set();
  const pages = new Set();
  let page = '';
  do {
    if (pages.has(page)) throw Error('群列表分页异常。');
    pages.add(page);
    const query = new URLSearchParams({ page_size: '100' });
    if (page) query.set('page_token', page);
    const data = api.listPage ? await api.listPage(page) : await request(api, 'chats?' + query);
    if (!Array.isArray(data.items) || typeof data.has_more !== 'boolean') throw Error('无法确认群列表。');
    for (const chat of data.items) {
      // Both public and private groups qualify. Group names are not identifiers.
      if (chat.external === false && chat.chat_status === 'normal' &&
          ['group', 'topic'].includes(chat.chat_mode) && /^oc_[a-zA-Z0-9_-]+$/.test(chat.chat_id)) {
        groups.add(chat.chat_id);
      }
    }
    page = data.has_more ? data.page_token : '';
    if (data.has_more && (typeof page !== 'string' || !page)) throw Error('群列表分页不完整。');
  } while (page);
  return groups;
}

export function cardContent(job) {
  if (!['likes', 'favorites'].includes(job.kind) || !Array.isArray(job.items) ||
      !job.items.length || job.items.length > batchLimit) throw Error('无效的新增批次。');
  const items = job.items.map(({ url, title, imageKey }) => {
    const [video] = videoLinks([url], true);
    if (!video || video.url !== url || (imageKey !== undefined && !/^img_[\w-]{6,160}$/.test(imageKey))) {
      throw Error('视频链接或飞书图片标识无效。');
    }
    return { url, title: videoTitle({ url, title }), imageKey };
  });
  return JSON.stringify(videoCard(names[job.kind], items));
}

export function appMessage(job) {
  if (job.format !== 'link') return { type: 'interactive', content: cardContent(job) };
  const text = Array.isArray(job.items) && singleVideoLink(job.items);
  if (!text || !Object.hasOwn(names, job.kind)) throw Error('无效的单条视频分享。');
  return { type: 'text', content: JSON.stringify({ text }) };
}

// Call serially for a batch. Store checkpoints under (appId, batch), including
// completed ones, so a retry can never add a new group or resend a success.
export async function publishJoined(config, job, service) {
  if (config.enabled !== true || config.webhookActive !== false) throw Error('应用推送未启用或原群仍在推送。');
  if (!/^cli_[a-zA-Z0-9]+$/.test(config.appId) || !Number.isSafeInteger(config.cutoverAt) ||
      config.cutoverAt <= 0 || !Number.isSafeInteger(job.createdAt) || job.createdAt < config.cutoverAt ||
      typeof job.batch !== 'string' || !/^[\w-]{8,80}$/.test(job.batch)) throw Error('应用或切换时间不符，不补发历史。');
  const { type, content } = appMessage(job);
  const key = config.appId + '/' + job.batch;
  const digest = createHash('sha256').update(content).digest('hex');
  const known = await service.load(key);
  if (known && known.digest !== digest) throw Error('同一批次的内容已改变。');
  if (known?.complete) return known;
  const identity = await service.getBotIdentity(config.appId);
  if (identity?.appId !== config.appId || !(identity.tenantAccessToken || (identity.listPage && identity.sendMessage))) {
    throw Error('未取得指定应用的发送身份。');
  }
  const api = identity.tenantAccessToken ? { fetch: service.fetch || fetch, token: identity.tenantAccessToken } : identity;
  const joined = await joinedGroups(api);
  const recipients = job.recipients ?? [...joined];
  if (!Array.isArray(recipients) || !recipients.length) throw Error('机器人尚未加入可投递的内部群。');
  const state = known || { digest, recipients: [...new Set(recipients)], sent: [], skipped: [] };
  if (!known) await service.save(key, structuredClone(state));
  let failed = 0;
  for (const chat of state.recipients) {
    if (state.sent.includes(chat) || state.skipped.includes(chat)) continue;
    if (!joined.has(chat)) state.skipped.push(chat);
    else {
      const uuid = createHash('sha256').update(key + '/' + chat).digest('hex').slice(0, 40);
      const result = await (api.sendMessage ? api.sendMessage(chat, type, content, uuid) :
        request(api, 'messages?receive_id_type=chat_id', {
          receive_id: chat, msg_type: type, content, uuid
        })).catch(() => null);
      if (!result?.message_id) {
        failed++;
        continue;
      }
      state.sent.push(chat);
      state.messageIds ??= {};
      state.messageIds[chat] = result.message_id;
    }
    await service.save(key, structuredClone(state));
  }
  if (failed) throw Error(failed + ' 个群缺少发送回执，请先核对群消息。');
  if (!state.sent.length) throw Error('原批次已没有可以接收的群。');
  state.complete = true;
  await service.save(key, structuredClone(state));
  return state;
}
