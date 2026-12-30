import { batchLimit, compare, deliver, profileOwner, refreshChoices, username, videoLinks, webhookURL } from './core.mjs';
import { readList } from './read-list.mjs';
import { videoTitle } from './cards.mjs';
import { checkUploader, coverPermission, prepareItems } from './covers.mjs';
import { readSnapshot, selectList, setNetworkMode } from './network.mjs';

const local = chrome.storage.local;
const session = chrome.storage.session;
const alarm = 'check-visible-lists';
const empty = () => ({ favorites: [], likes: [], pending: null, sent: 0 });
const trusted = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
let operations = Promise.resolve();
function serial(task) {
  const next = operations.then(task, task);
  operations = next.catch(() => {});
  return next;
}

async function watches() {
  return (await session.get('watch')).watch || {};
}
async function pauses() {
  return (await session.get('paused')).paused || {};
}
async function clearPause(kind) {
  const paused = kind ? await pauses() : {};
  if (kind) delete paused[kind];
  await session.set({ paused });
  await badge(Object.keys(paused).length ? '!' : '');
}
async function pause(kind, reason) {
  const watch = await watches();
  delete watch[kind];
  await setWatches(watch);
  const paused = await pauses();
  paused[kind] = reason;
  await session.set({ paused });
  await badge('!');
}
async function setWatches(watch) {
  await session.set({ watch });
  if (Object.keys(watch).length) {
    if (!await chrome.alarms.get(alarm)) await chrome.alarms.create(alarm, { periodInMinutes: 1 });
  } else {
    await chrome.alarms.clear(alarm);
  }
}

async function profileTab(tabId, owner) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || profileOwner(tab.url) !== owner) throw Error('请打开 @' + owner + ' 的 TikTok 个人主页。');
  return tab;
}
async function scan(tabId, config, manualKind, restoreKind = null, includeCover = false) {
  const { owner } = config;
  const tab = await profileTab(tabId, owner);
  if (restoreKind && tab.active !== false) throw Error('刷新时切到了前台，请确认列表后重新开启。');
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId }, func: readList, args: [owner, manualKind || null, restoreKind, includeCover]
  }).catch(() => { throw Error('网页不可用，请重新打开扩展并检查该列表。'); });
  const data = frame?.result;
  if (!data || data.error) throw Error(data?.error || '无法读取此页面，请刷新后重试。');
  const snapshot = config.network ? await readSnapshot(tabId, frame.documentId, data.kind) : null;
  const result = selectList(data, videoLinks(data.hrefs || []), snapshot, owner);
  if (data.choose && !result.items.length) return data;
  const thumbnails = new Map();
  data.thumbnails?.forEach((image, i) => {
    const url = videoLinks([data.hrefs[i]])[0]?.url;
    if (url && !thumbnails.has(url)) thumbnails.set(url, image);
  });
  for (const item of result.items) {
    const image = thumbnails.get(item.url);
    if (image?.alt || item.title || config.format === 'cover' || config.format === 'title') {
      item.title = videoTitle(item, image?.alt);
    }
    if (includeCover && image?.src) item.cover = image.src;
  }
  return result;
}

async function maybeRefresh(watch, kind, owner) {
  const task = watch[kind];
  const now = Date.now();
  if (!task.refreshMinutes || now < task.lastRefresh + task.refreshMinutes * 60000) return;
  const tab = await profileTab(task.tabId, owner);
  if (tab.active !== false || tab.audible || tab.discarded || tab.status !== 'complete' || tab.pendingUrl) {
    task.deferred = true;
    return;
  }
  task.refreshingAt = now;
  delete task.deferred;
  await setWatches(watch);
  await chrome.tabs.reload(task.tabId).catch(() => { throw Error('标签页无法刷新，请重新打开个人主页。'); });
}

function remember(library, kind, items) {
  library[kind] = [...new Set([...items.map(item => item.id), ...library[kind]])].slice(0, 10000);
}

// The pending batch is committed before network I/O. Failed or ambiguous responses
// remain visible for a human retry, including after the service worker restarts.
async function send(config, library, job) {
  library.pending = job;
  await local.set({ library });
  try {
    await deliver(config, job);
    remember(library, job.kind, job.items);
    library.sent += job.items.length;
    library.missingCovers = job.format === 'cover' ? job.items.filter(item => !item.imageKey).length : 0;
    library.pending = null;
    await local.set({ library });
    await badge(Object.keys(await pauses()).length ? '!' : '');
  } catch (err) {
    await setWatches({});
    await badge('!');
    throw err;
  }
}
async function badge(text) {
  await chrome.action.setBadgeBackgroundColor({ color: '#a74422' });
  await chrome.action.setBadgeText({ text });
}

async function handle(msg) {
  await trusted;
  const { config, library = empty() } = await local.get(['config', 'library']);
  const watch = await watches();
  if (msg.action === 'state') {
    return {
      owner: config?.owner,
      network: Boolean(config?.network),
      destination: config?.url && (config.url.startsWith('https://open.larksuite.com/') ? 'Lark' : '飞书') + ' ····' + config.url.slice(-4),
      signed: Boolean(config?.secret),
      format: config?.format || 'text', revision: config?.revision, missingCovers: library.missingCovers || 0,
      likes: library.likes.length, favorites: library.favorites.length, sent: library.sent,
      pending: library.pending, watch, paused: await pauses()
    };
  }
  if (msg.action === 'clear') {
    await setWatches({});
    await setNetworkMode(config?.network && config.owner, null);
    if (config?.format === 'cover') await chrome.permissions.remove(coverPermission).catch(() => {});
    await local.clear();
    await clearPause();
    return;
  }
  if (msg.action === 'setup') {
    const owner = username(msg.owner);
    const url = msg.url.trim() ? webhookURL(msg.url) : config?.url;
    const changed = config?.owner !== owner || url !== config?.url;
    if (changed && library.pending) throw Error('请先处理原群的待发送记录。');
    const secret = msg.removeSecret ? '' : msg.secret.trim() || (config?.url === url ? config?.secret : '') || '';
    const network = msg.network === true;
    const format = msg.format ?? 'text';
    if (!['text', 'title', 'cover'].includes(format)) throw Error('未知消息格式。');
    if (format === 'cover') {
      if (!url || url.startsWith('https://open.larksuite.com/')) throw Error('封面卡片需要已配置的飞书群机器人。');
      await checkUploader();
    }
    await setNetworkMode(config?.network && config.owner, network && owner);
    await setWatches({});
    await clearPause();
    if (library.pending) await badge('!');
    await local.set({ config: { owner, url, secret, network, format, revision: crypto.randomUUID() },
      library: changed ? empty() : library });
    if (config?.format === 'cover' && format !== 'cover') await chrome.permissions.remove(coverPermission).catch(() => {});
    return;
  }
  if (!config) throw Error('请先填写自己的 TikTok 用户名。');
  if (msg.action === 'test') {
    if (!config.url) throw Error('请先保存群机器人 Webhook。');
    return deliver(config, { kind: 'test', items: [] });
  }
  if (msg.action === 'stop') {
    await setWatches({});
    return;
  }
  if (msg.action === 'retry' || msg.action === 'discard') {
    if (!library.pending || msg.batch !== library.pending.batch) throw Error('待发送记录已变更，请重新打开。');
    if (msg.action === 'retry') return send(config, library, library.pending);
    remember(library, library.pending.kind, library.pending.items);
    library.pending = null;
    await local.set({ library });
    return badge(Object.keys(await pauses()).length ? '!' : '');
  }
  if (library.pending) throw Error('请先处理上次未确认的推送。');
  const automatic = msg.action === 'tick';
  if (automatic && watch[msg.kind]?.tabId !== msg.tabId) return;
  if (automatic) {
    const task = watch[msg.kind];
    if (task.refreshingAt && Date.now() - task.refreshingAt > 45000) {
      throw Error('页面刷新超时。请检查网络和登录状态。');
    }
    if (task.refreshingAt !== msg.refreshingAt) return;
  }
  const format = config.format || 'text';
  const result = await scan(msg.tabId, config, msg.manualKind, null,
    format === 'cover' && (msg.action === 'send' || automatic));
  if (result.choose && msg.action === 'scan') return result;
  const { kind, items } = result;
  if (!kind || (msg.kind && msg.kind !== kind)) throw Error('已切换列表，请重新检查。');
  const delta = compare(library[kind], items);
  const { status, fresh } = delta;
  if (msg.action === 'scan') return { ...result, ...delta };
  if ((!automatic || msg.refreshingAt) && JSON.stringify(msg.preview) !== JSON.stringify(items.map(item => item.id))) {
    throw Error('页面列表已变化，请重新检查。');
  }
  if (!automatic && config.network && JSON.stringify(msg.previewUrls) !== JSON.stringify(items.map(item => item.url))) {
    throw Error('视频链接已变化，请重新检查。');
  }
  if (!automatic && msg.action === 'send' && format !== 'text' &&
      (msg.format !== format || msg.revision !== config.revision ||
       JSON.stringify(msg.contents) !== JSON.stringify(fresh.slice(-batchLimit).map(item => [item.url, item.title])))) {
    throw Error('目标群、格式或视频内容已变化，请重新检查。');
  }
  if (msg.action === 'baseline') {
    remember(library, kind, items);
    delete watch[kind];
    await setWatches(watch);
    await clearPause(kind);
    await local.set({ library });
    return;
  }
  if (!config.url) throw Error('请在设置中填写群机器人 Webhook。');
  if (msg.action === 'watch' || automatic) {
    if (status !== 'ok') {
      const reason = status === 'many' ? '超过 10 条新增，请手动分批确认。' : '未找到已知视频，请手动核对列表。';
      await pause(kind, reason);
      throw Error('已停止自动推送。' + reason);
    }
    if (!result.automatic) throw Error('需要手动确认当前列表。');
    if (result.verifiedCount !== undefined && fresh.length > result.verifiedCount) {
      throw Error('部分新增视频尚未在页面显示，请手动核对。');
    }
    if (msg.action === 'watch') {
      if (fresh.length) throw Error('请先处理已发现的新增。');
      const refreshMinutes = msg.refreshMinutes ?? 0;
      if (!refreshChoices.includes(refreshMinutes)) throw Error('刷新间隔不受支持。');
      for (const k of Object.keys(watch)) if (watch[k].tabId === msg.tabId) delete watch[k];
      watch[kind] = { tabId: msg.tabId, checked: Date.now(), refreshMinutes, lastRefresh: Date.now(), source: result.source };
      await clearPause(kind);
    } else {
      watch[kind].checked = Date.now();
      watch[kind].source = result.source;
      if (msg.refreshingAt) {
        delete watch[kind].refreshingAt;
        watch[kind].lastRefresh = Date.now();
      } else if (!fresh.length) {
        await maybeRefresh(watch, kind, config.owner);
      }
    }
    await setWatches(watch);
    if (!fresh.length) return;
  }
  if (!automatic && msg.action !== 'send') throw Error('未知操作。');
  if (!fresh.length || (!automatic && msg.count !== fresh.length)) throw Error('待推送内容有变化，请重新检查。');
  if (!automatic && status === 'many') {
    delete watch[kind];
    await setWatches(watch);
  }
  // For a large gap, a manual send starts with the oldest batch to keep the remaining prefix discoverable.
  const batchItems = await prepareItems(fresh.slice(-batchLimit), format);
  await send(config, library, { batch: crypto.randomUUID(), kind, format, items: batchItems });
}

async function checkRefresh(kind, sender) {
  if (!['favorites', 'likes'].includes(kind) ||
      sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab?.id) return false;
  const task = (await watches())[kind];
  if (!task?.refreshingAt || task.tabId !== sender.tab.id || Date.now() - task.refreshingAt > 45000) return false;
  const { config } = await local.get('config');
  if (!config || profileOwner(sender.url) !== config.owner) return false;
  const tab = await profileTab(task.tabId, config.owner);
  return tab.active === false && !tab.audible && !tab.discarded && !tab.pendingUrl;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.action === 'checkRefresh') {
    checkRefresh(msg.kind, sender).then(reply, () => reply(false));
    return true;
  }
  if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
  serial(() => handle(msg)).then(data => reply({ data })).catch(err => reply({ error: err.message }));
  return true;
});

async function tick(kind, tabId, refreshingAt, preview) {
  try {
    await handle({ action: 'tick', kind, tabId, refreshingAt, preview });
  } catch (err) {
    const task = (await watches())[kind];
    if (task?.tabId === tabId) await pause(kind, err.message);
  }
}
chrome.alarms.onAlarm.addListener(event => {
  if (event.name !== alarm) return;
  return serial(async () => {
    const current = await watches();
    if (!Object.keys(current).length) return setWatches({});
    for (const [kind, { tabId }] of Object.entries(current)) {
      await tick(kind, tabId);
    }
  });
});

// Never hold the queue while a reloaded page is hydrating. Stop, clear and
// changing the recipient can invalidate this refresh while the tab is loading.
const restoring = new Set();
async function finishReload(tabId) {
  const entry = Object.entries(await watches()).find(([, task]) => task.tabId === tabId && task.refreshingAt);
  if (!entry) return;
  const [kind, { refreshingAt }] = entry;
  const key = tabId + '/' + refreshingAt;
  if (restoring.has(key)) return;
  restoring.add(key);
  try {
    const { config } = await local.get('config');
    if (!config) return;
    const result = await scan(tabId, config, null, kind);
    if (result.kind !== kind || !result.automatic || !result.items.length) {
      throw Error('刷新后无法确认来源，请手动检查列表。');
    }
    // Check the current binding and read the live page once more before a send.
    await serial(() => tick(kind, tabId, refreshingAt, result.items.map(item => item.id)));
  } catch (error) {
    await serial(async () => {
      const task = (await watches())[kind];
      if (task?.tabId === tabId && task.refreshingAt === refreshingAt) await pause(kind, error.message);
    });
  } finally {
    restoring.delete(key);
  }
}
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'complete') return finishReload(tabId);
});
chrome.tabs.onRemoved.addListener(tabId => serial(async () => {
  const watch = await watches();
  const kind = Object.keys(watch).find(k => watch[k].tabId === tabId);
  if (kind) await pause(kind, '标签页已关闭，请重新打开并开启自动推送。');
}));
