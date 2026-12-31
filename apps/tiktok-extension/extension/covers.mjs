import { videoTitle } from './cards.mjs';

export const host = 'com.dogebot.tiktok_cover';
const origins = ['https://p16-common-sign.tiktokcdn.com', 'https://p19-common-sign.tiktokcdn.com'];
export const coverPermission = { permissions: ['nativeMessaging'], origins: origins.map(origin => origin + '/*') };

export async function checkUploader() {
  if (!await chrome.permissions.contains(coverPermission)) throw Error('请授权图片域名和本机封面助手。');
  const result = await chrome.runtime.sendNativeMessage(host, { type: 'ping' }).catch(() => null);
  if (!result?.ready) throw Error('未连接本机封面助手，请检查安装与 lark-cli，或选择标题卡片。');
}

export function coverURL(value) {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (origins.includes(url.origin) && !url.username && !url.password && !url.hash) return url.href;
  } catch { /* Missing or invalid thumbnail. */ }
}

async function imageBlob(url) {
  const response = await fetch(url, {
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
    signal: AbortSignal.timeout(6000)
  });
  const type = response.headers.get('content-type')?.split(';')[0];
  const limit = 3 * 1024 * 1024;
  if (!response.ok || !/^image\/(jpe?g|png|webp|avif)$/i.test(type) ||
      Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('封面不可用');
  }
  const reader = response.body.getReader();
  const parts = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      throw Error('封面过大');
    }
    parts.push(value);
  }
  return new Blob(parts, { type });
}

// Decode in Chrome, bound output dimensions and strip metadata. The host sees only JPEG bytes.
async function upload(url, appId) {
  const blobIn = await imageBlob(url).catch(() => { throw Error('无法读取封面，请刷新列表后重新检查。'); });
  const bitmap = await createImageBitmap(blobIn).catch(() => { throw Error('封面格式不可用，请检查列表。'); });
  const scale = Math.min(1, 960 / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  try {
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } finally { bitmap.close(); }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  if (blob.size > 1024 * 1024) throw Error('封面过大');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  const message = { type: 'upload', image: btoa(binary) };
  if (appId) message.appId = appId;
  const reply = await chrome.runtime.sendNativeMessage(host, message).catch(() => null);
  if (/^img_[\w-]{6,160}$/.test(reply?.imageKey)) return reply.imageKey;
  throw Error('上传封面失败。请检查本机助手和飞书应用权限，群消息尚未发送。');
}

export async function prepareItems(items, format, appId) {
  const batch = items.map(({ id, url }) => ({ id, url }));
  if (format === 'text' || format === 'link') return batch;
  items.forEach((item, i) => { batch[i].title = videoTitle(item); });
  if (format !== 'cover') return batch;
  if (!await chrome.permissions.contains(coverPermission)) throw Error('请在设置中重新授权封面卡片。');
  // Only new, confirmed links get here. Keep fanout bounded and never persist signed CDN URLs.
  let next = 0;
  let failed;
  async function processImages() {
    while (!failed && next < items.length) {
      const i = next++;
      const url = coverURL(items[i].cover);
      if (!url) continue;
      try { batch[i].imageKey = await upload(url, appId); }
      catch (err) { failed = err; }
    }
  }
  await Promise.all([processImages(), processImages()]);
  if (failed) throw failed;
  return batch;
}
