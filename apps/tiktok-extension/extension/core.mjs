import { videoCard } from './cards.mjs';

export const names = { favorites: '收藏', likes: '点赞' };
export const batchLimit = 10;
export const refreshChoices = [0, 5, 10, 15];

export function username(input) {
  const value = input.trim().replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9_.]{1,32}$/.test(value)) throw Error('请填写 TikTok 用户名，例如 @example。');
  return value;
}

export function profileOwner(address) {
  const url = new URL(address);
  const match = url.pathname.match(/^\/@([a-zA-Z0-9_.]{1,32})\/?$/);
  if (url.origin !== 'https://www.tiktok.com' || !match) throw Error('请打开 TikTok 网页版的个人主页，切到收藏或点赞。');
  return username(match[1]);
}

export function videoLinks(hrefs, includePhotos = false) {
  const videos = new Map();
  for (const href of hrefs) {
    let url;
    try { url = new URL(href, 'https://www.tiktok.com'); } catch { continue; }
    if (url.origin !== 'https://www.tiktok.com') continue;
    const match = url.pathname.match(/^\/@[a-zA-Z0-9_.]{1,32}\/(?:video|photo)\/(\d{10,24})\/?$/);
    if (!includePhotos && url.pathname.includes('/photo/')) continue;
    if (match) videos.set(match[1], { id: match[1], url: url.origin + url.pathname.replace(/\/$/, '') });
  }
  return [...videos.values()];
}

// Keep identifiers and tracking parameters out of group messages and storage.
export function singleVideoLink(items) {
  if (items.length !== 1) return;
  const [video] = videoLinks([items[0].url]);
  if (video && video.url === items[0].url) return video.url + '?is_from_webapp=1&sender_device=pc';
}

// Lists must be ordered newest first. Scrolling into older rows must not generate notifications.
export function compare(seen, items) {
  if (!items.length) throw Error('列表里暂无可识别的视频。请确认登录状态、切到列表顶部并等加载完毕。');
  if (!seen.length) return { status: 'first', fresh: [] };
  const known = new Set(seen);
  const overlap = items.findIndex(item => known.has(item.id));
  if (overlap === -1) return { status: 'gap', fresh: [] };
  const fresh = items.slice(0, overlap);
  return { status: fresh.length > batchLimit ? 'many' : 'ok', fresh };
}

export function webhookURL(input) {
  const value = input.trim();
  if (!/^https:\/\/open\.(feishu\.cn|larkoffice\.com|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9_-]{8,128}$/.test(value)) {
    throw Error('请填写飞书或 Lark 的群自定义机器人 Webhook 地址。');
  }
  return value;
}

export async function payload(kind, items, secret, now = Date.now(), format = 'text') {
  let body;
  if (kind !== 'test' && (format === 'title' || format === 'cover')) {
    body = { msg_type: 'interactive', card: videoCard(names[kind], items) };
  } else {
    const text = kind === 'test' ? '拾集 · TikTok 推送测试\n群机器人已连接。这条测试消息不含个人信息或视频链接。'
      : ['TikTok · 新增' + names[kind] + ' ' + items.length + ' 条', ...items.map(item => item.url)].join('\n');
    body = { msg_type: 'text', content: { text } };
  }
  if (secret) {
    body.timestamp = String(Math.floor(now / 1000));
    const bytes = new TextEncoder().encode(body.timestamp + '\n' + secret);
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, new Uint8Array());
    body.sign = btoa(String.fromCharCode(...new Uint8Array(signature)));
  }
  return body;
}

export async function deliver(config, job, request = fetch) {
  const endpoint = webhookURL(config.url);
  const body = await payload(job.kind, job.items, config.secret, Date.now(), job.format);
  let response;
  try {
    response = await request(endpoint, {
      method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000)
    });
  } catch {
    throw Error('网络中断或超时，发送结果未知。请核对群消息后再重试。');
  }
  if (!response.ok) throw Error('群机器人返回 HTTP ' + response.status + '，请检查网络或配置。');
  const result = await response.json().catch(() => null);
  const code = result?.code ?? result?.StatusCode;
  if (code === 11221) throw Error('群机器人没有权限使用本条封面，请检查飞书应用的图片上传身份。');
  if (code !== 0) throw Error('机器人未确认成功，返回码 ' + (Number.isInteger(code) ? code : '未知') + '。请检查签名、关键词和频率限制。');
}
