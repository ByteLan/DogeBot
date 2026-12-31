import { batchLimit, names, profileOwner, videoLinks } from './core.mjs';
import { coverURL } from './covers.mjs';
import { videoTitle } from './cards.mjs';
import { checkSessionList } from './session-check.mjs';
import { profileMatches, tiktokPermission } from './network.mjs';

export const kinds = Object.keys(names);

export async function assertProfile(tabId, owner) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw Object.assign(Error('绑定页已关闭。'), { closed: true });
  if (tab.incognito || !tab.url || profileOwner(tab.url) !== owner) throw Error('请保持 @' + owner + ' 的个人主页打开。');
  if (tab.pendingUrl || tab.status === 'loading') {
    throw Object.assign(Error('个人主页正在加载。'), { transient: true });
  }
}

// Only called for a running, explicitly opted-in subscription. Never activate
// a tab or navigate an existing page to a different account.
export async function findOrOpenProfile(owner) {
  if (!await chrome.permissions.contains(tiktokPermission)) return null;
  const tabs = await chrome.tabs.query({ url: profileMatches(owner), windowType: 'normal' });
  const profile = tabs.find(tab => {
    if (tab.incognito || tab.pendingUrl || !tab.url || tab.discarded) return false;
    try { return profileOwner(tab.url) === owner; } catch { return false; }
  });
  if (profile) return profile;
  const window = (await chrome.windows.getAll({ windowTypes: ['normal'] })).find(w => !w.incognito);
  if (!window) return null;
  return chrome.tabs.create({ windowId: window.id, active: false, url: 'https://www.tiktok.com/@' + owner });
}

async function inProfile(tabId, owner, kind, operation, request = null) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId }, world: 'ISOLATED', func: checkSessionList, args: [owner, kind, operation, request]
  }).catch(() => []);
  const data = frame?.result;
  if (!data || data.error) {
    const prefix = kind ? names[kind] + ' · ' : '';
    if (!data) await assertProfile(tabId, owner);
    const error = Error(prefix + (data?.error || '暂时无法访问主页，请检查页面和站点权限。'));
    error.transient = !data || data.transient === true;
    error.conflict = data?.conflict === true;
    throw error;
  }
  return data;
}

export async function preparePair(tabId, owner) {
  await assertProfile(tabId, owner);
  const { expires } = await inProfile(tabId, owner, null, 'prepare');
  if (!Number.isSafeInteger(expires)) throw Error('无法准备接口。');
  return expires;
}

export async function restorePreparation(tabId, owner, expires) {
  await assertProfile(tabId, owner);
  await inProfile(tabId, owner, null, 'restore', expires);
}

export async function capturePair(tabId, owner, expires) {
  await assertProfile(tabId, owner);
  const { requests, expired } = await inProfile(tabId, owner, null, 'collect', expires);
  if (expired) return null;
  if (!requests?.favorites || !requests?.likes) throw Error('请先打开收藏和已赞。');
  return requests;
}

function toItems(kind, data) {
  if (data.kind !== kind || !Array.isArray(data.rows) || !data.rows.length || data.rows.length > 150) {
    throw Error(names[kind] + '接口未返回有效列表。');
  }
  const items = new Map();
  for (const row of data.rows) {
    const url = 'https://www.tiktok.com/@' + row.author + (row.photo ? '/photo/' : '/video/') + row.id;
    const [video] = videoLinks([url], true);
    if (video?.id !== row.id || video?.url !== url) throw Error('接口作品链接无效。');
    if (items.has(row.id)) continue;
    items.set(row.id, { ...video, title: videoTitle({ url, title: row.title }), cover: coverURL(row.cover) });
  }
  return [...items.values()];
}

export async function fetchPair(tabId, owner, requests) {
  await assertProfile(tabId, owner);
  const pairs = await Promise.all(kinds.map(async kind => {
    const data = await inProfile(tabId, owner, kind, 'poll', requests[kind]);
    return [kind, toItems(kind, data)];
  }));
  await assertProfile(tabId, owner);
  return Object.fromEntries(pairs);
}

// Anchor to the newest surviving item of the previous page. A re-like may
// move a known item above a genuinely new one. A deletion can expose old rows
// at the bottom, which must never be published.
export function beforePreviousHead(kind, head, items, seen) {
  const positions = new Map(items.map((item, index) => [item.id, index]));
  const boundary = head.find(id => positions.has(id));
  if (!boundary) throw Error(names[kind] + '首屏与上次没有交集，请确认账号及列表。');
  const fresh = items.slice(0, positions.get(boundary)).filter(item => !seen.has(item.id));
  if (fresh.length > batchLimit) throw Error(names[kind] + '超过 10 条新增，请手动核对。');
  return fresh;
}
