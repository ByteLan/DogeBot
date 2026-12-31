import { batchLimit, compare, deliver, names, profileOwner, refreshChoices, singleVideoLink, username, videoLinks, webhookURL } from './core.mjs';
import { readList } from './read-list.mjs';
import { videoTitle } from './cards.mjs';
import { checkUploader, coverPermission, coverURL, host, prepareItems } from './covers.mjs';
import { readSnapshot, selectList, setNetworkMode, tiktokPermission } from './network.mjs';
import { assertProfile, beforePreviousHead, capturePair, fetchPair, findOrOpenProfile, kinds, preparePair, restorePreparation } from './api-watch.mjs';

const local = chrome.storage.local;
const session = chrome.storage.session;
const alarm = 'check-visible-lists';
const historyLimit = 10000;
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
  await session.set(Object.keys(watch).length ? { watch } : { watch, apiDraft: null });
  if (Object.keys(watch).length) {
    if (!await chrome.alarms.get(alarm)) await chrome.alarms.create(alarm, { periodInMinutes: 1 });
  } else {
    await chrome.alarms.clear(alarm);
  }
}

function watchingAPI(watch) {
  return kinds.some(kind => watch[kind]?.source === 'API');
}
// Remember only the user's choice. Never persist a request, cursor or active
// subscription across browser sessions. A different app has different groups.
const grantKey = config => 'apiGrant/' + config.owner + '/' + config.app.appId;
async function grantFor(config) {
  if (!config?.app) return;
  const key = grantKey(config);
  return (await local.get(key))[key];
}
function publicWatches(watch) {
  return Object.fromEntries(Object.entries(watch).map(([kind, task]) => {
    if (task.source !== 'API') return [kind, task];
    const { tabId, checked, source, warning, rounds, autoResume } = task;
    return [kind, { tabId, checked, source, warning, rounds, autoResume, count: task.head.length }];
  }));
}

async function stopPair(reason) {
  await setWatches({});
  await session.set({ paused: { favorites: reason, likes: reason } });
  await badge('!');
}

// Rotate the run on every move. Requests completing on the former tab must
// not advance either list or send messages, including after a quick rebind.
async function movePair(watch, tabId) {
  const run = crypto.randomUUID();
  for (const kind of kinds) {
    const task = watch[kind];
    task.run = run;
    task.tabId = tabId;
    task.warning = tabId === null ? '等待接续' : '正在核对原列表';
    task.reconnecting = tabId !== null;
  }
  await setWatches(watch);
}

async function reconnect(watch, config, library, tabId) {
  const first = watch.favorites;
  if (first?.tabId !== null || first.run !== watch.likes?.run || !config?.app ||
      first.revision !== config.revision || !library || library.pending) {
    return stopPair('请核对配置和待确认的批次。');
  }
  if (tabId !== undefined) {
    await assertProfile(tabId, config.owner);
    await movePair(watch, tabId);
    return watch;
  }
  if (!first.autoResume || await grantFor(config) !== 'auto') return;
  const tab = await findOrOpenProfile(config.owner).catch(() => null);
  if (!tab || !Number.isInteger(tab.id) || tab.incognito) return;
  await movePair(watch, tab.id);
  // onUpdated or the next alarm will take over for a newly created tab.
  if (tab.status === 'complete' && !tab.pendingUrl) return watch;
}

async function startPair(msg, config, library) {
  if (!config.app || msg.revision !== config.revision || library.pending) throw Error('请核对应用、账号和待确认的推送。');
  const { owner, revision } = config;
  const { tabId } = msg;
  async function prepare() {
    const expires = await preparePair(tabId, owner);
    await session.set({ apiDraft: { tabId, revision, expires } });
  }
  if (msg.action === 'prepareAPI') return prepare();
  const { apiDraft } = await session.get('apiDraft');
  if (!apiDraft || apiDraft.tabId !== tabId || apiDraft.revision !== revision) {
    throw Error('准备页或设置已改变，请回到原主页核对。');
  }
  const autoResume = msg.autoResume === true;
  if (autoResume && !await chrome.permissions.contains(tiktokPermission)) {
    throw Error('自动接续需要 TikTok 站点权限，可取消勾选后仅在当前页开启。');
  }
  if (msg.action === 'recoveryChoice') {
    await session.set({ apiDraft: { ...apiDraft, autoResume } });
    return;
  }
  if (!await grantFor(config) && msg.authorize !== true) throw Error('请先确认此账号的接收范围。');
  // A failed list load should not ask the same user to authorize again.
  await local.set({ [grantKey(config)]: autoResume ? 'auto' : 'manual' });
  let requests;
  try {
    if (apiDraft.expires > Date.now()) requests = await capturePair(tabId, owner, apiDraft.expires);
  } catch (error) {
    if (error.conflict) await session.set({ apiDraft: null });
    throw error;
  }
  if (!requests) {
    await prepare();
    return { renewed: true };
  }
  const pages = await fetchPair(tabId, owner, requests);
  const watch = {};
  const run = crypto.randomUUID();
  const checked = Date.now();
  for (const kind of kinds) {
    const previous = new Set(library[kind]);
    const head = pages[kind].map(item => item.id);
    if (previous.size && !head.some(id => previous.has(id))) throw Error(names[kind] + '与本机记录无交集，请先核对账号。');
    watch[kind] = { tabId, run, checked, revision, autoResume, source: 'API', request: requests[kind], head, rounds: 0 };
  }
  // Never let either list start sending until BOTH baselines are durable.
  for (const kind of kinds) remember(library, kind, pages[kind]);
  delete library.imported;
  await local.set({ library });
  await session.set({ apiDraft: null });
  await setWatches(watch);
  await clearPause();
}

async function profileTab(tabId, owner) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || profileOwner(tab.url) !== owner) throw Error('请打开 @' + owner + ' 的 TikTok 个人主页。');
  return tab;
}
async function scan(tabId, config, manualKind, restoreKind = null, includeCover = false, recordHistory = false) {
  const { owner } = config;
  const includePhotos = Boolean(config.app);
  const tab = await profileTab(tabId, owner);
  if (restoreKind && tab.active !== false) throw Error('刷新时切到了前台，请确认列表后重新开启。');
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId }, func: readList,
    args: [owner, manualKind || null, restoreKind, includeCover, includePhotos, recordHistory ? historyLimit : 0]
  }).catch(() => { throw Error('网页不可用，请重新打开扩展并检查该列表。'); });
  const data = frame?.result;
  if (!data || data.error) throw Error(data?.error || '无法读取此页面，请刷新后重试。');
  const snapshot = config.network ? await readSnapshot(tabId, frame.documentId, data.kind) : null;
  const result = selectList(data, videoLinks(data.hrefs || [], includePhotos), snapshot, owner);
  if (data.choose && !result.items.length) return data;
  if (recordHistory) result.older = videoLinks(data.olderHrefs || [], includePhotos);
  const thumbnails = new Map();
  data.thumbnails?.forEach((image, i) => {
    const url = videoLinks([data.hrefs[i]], includePhotos)[0]?.url;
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
  library[kind] = [...new Set([...items.map(item => item.id), ...library[kind]])].slice(0, historyLimit);
  if (library.needsBaseline) library.needsBaseline = library.needsBaseline.filter(k => k !== kind);
}

async function applicationCall(type, appId, data = {}) {
  const result = await chrome.runtime.sendNativeMessage(host, { type, appId, ...data }).catch(() => null);
  if (!appId || result?.appId !== appId) throw Error('应用助手没有确认操作，请检查绑定和群回执。');
  return result;
}

async function recipients(appId) {
  const result = await applicationCall('groups', appId);
  if (!result.bound || !Array.isArray(result.recipients)) throw Error('无法确认该机器人的群列表。');
  return result;
}

function canShare(config, library, watch, kind) {
  return Boolean(Object.hasOwn(names, kind) && config?.app && !library.pending &&
    !Object.keys(watch).length && library.needsBaseline?.includes(kind));
}

// Explicit, one-list, one-group import. No alarms or API-only entries.
// Refresh the actual page and group membership check before each card.
async function shareList(msg, config, library, watch) {
  const { kind } = msg;
  if (!canShare(config, library, watch, kind)) throw Error('需首次接入应用、停止自动检查并处理待确认批次。');
  const appId = config.app.appId;
  const application = await recipients(appId);
  const groups = application.recipients.map((id, i) => ({ id, name: application.names?.[i] || id }));
  if (!groups.length) throw Error('机器人未加入可投递的群。');
  const tabs = await chrome.tabs.query({});
  const matches = [];
  for (const tab of tabs) {
    if (!tab.url?.startsWith('https://www.tiktok.com/@')) continue;
    const list = await scan(tab.id, { ...config, network: false }, null, null, true).catch(() => null);
    if (list?.kind === kind && list.automatic && list.items.length) matches.push({ tabId: tab.id, items: list.items });
  }
  if (matches.length !== 1) throw Error('请只打开一个' + names[kind] + '列表，加载所需作品后回到顶部，再从该页点击拾集。');
  const { tabId, items } = matches[0];
  const progress = library.imported?.[kind];
  const done = new Set(progress?.ids);
  const remaining = items.filter(i => !done.has(i.id));
  if (!remaining.length) throw Error('本页已分享完毕。');
  const cards = Math.ceil(remaining.length / batchLimit);
  const batch = remaining.slice(0, Math.ceil(remaining.length / cards));
  const format = singleVideoLink(batch) ? 'link' : config.format;
  const rows = items.map(i => [i.url, i.title]);
  // Compare a fixed-order snapshot. Chrome can reorder dictionary keys in storage.
  const plan = JSON.stringify([kind, tabId, config.revision, rows, [...done], groups.map(g => [g.id, g.name])]);
  if (msg.action === 'sharePreview') {
    const nonce = crypto.randomUUID();
    await session.set({ share: { nonce, plan, at: Date.now() } });
    return { nonce, appName: config.app.name, groups, locked: progress?.chat, total: items.length,
      count: remaining.length, cards, titles: batch.map(i => i.title), format,
      covers: batch.filter(i => coverURL(i.cover)).length };
  }
  const { share } = await session.get('share');
  if (!share || msg.nonce !== share.nonce || Date.now() - share.at > 600000) throw Error('预览已过期，请重新预览。');
  if (share.plan !== plan) throw Error('作品或群列表已变化，请重新预览。');
  if (!application.recipients.includes(msg.chat) || (progress && progress.chat !== msg.chat)) {
    throw Error('群与本次分享不符，请检查预览。');
  }
  await session.set({ share: null });
  const prepared = await prepareItems(batch, format, appId);
  if (format === 'cover' && prepared.some(i => !i.imageKey)) throw Error('封面不完整，请加载图片后重新预览。');
  await send(config, library, { batch: crypto.randomUUID(), createdAt: Date.now(), kind,
    appId, recipients: [msg.chat], format, items: prepared, manualImport: true, more: cards > 1 });
  return { sent: prepared.length, remaining: remaining.length - prepared.length };
}

function recordBatch(library, job) {
  remember(library, job.kind, job.items);
  if (job.manualImport && job.more) {
    library.needsBaseline.push(job.kind);
    library.imported ??= {};
    library.imported[job.kind] = { chat: job.recipients[0],
      ids: [...(library.imported[job.kind]?.ids || []), ...job.items.map(i => i.id)] };
  } else if (library.imported) delete library.imported[job.kind];
}

// The pending batch is committed before network I/O. Failed or ambiguous responses
// remain visible for a human retry, including after the service worker restarts.
async function send(config, library, job) {
  library.pending = job;
  await local.set({ library });
  try {
    if (config.app || job.appId) {
      if (!config.app || job.appId !== config.app.appId) throw Error('原应用身份已改变，不能重试。');
      const result = await applicationCall('publish', job.appId, { job, cutoverAt: config.app.cutoverAt });
      if (!Number.isInteger(result.delivered) || result.delivered < 1 ||
          result.delivered + result.skipped !== job.recipients.length) throw Error('群回执不完整，请先核对。');
    } else {
      await deliver(config, job);
    }
    recordBatch(library, job);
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
  if (msg.action === 'sharePreview' || msg.action === 'shareCard') return shareList(msg, config, library, watch);
  if (msg.action === 'state') {
    const { apiDraft } = await session.get('apiDraft');
    const grant = await grantFor(config);
    const draft = apiDraft && apiDraft.revision === config?.revision && apiDraft.tabId === msg.tabId ? apiDraft : null;
    return {
      owner: config?.owner,
      network: Boolean(config?.network),
      app: config?.app,
      shareKinds: Object.keys(names).filter(kind => canShare(config, library, watch, kind)),
      destination: config?.app ? config.app.name + ' · 全部内部群' :
        config?.url && (config.url.startsWith('https://open.larksuite.com/') ? 'Lark' : '飞书') + ' ····' + config.url.slice(-4),
      signed: Boolean(config?.secret),
      format: config?.format || 'text', revision: config?.revision, missingCovers: library.missingCovers || 0,
      likes: library.likes.length, favorites: library.favorites.length, sent: library.sent,
      pending: library.pending, watch: publicWatches(watch), paused: await pauses(),
      authorized: Boolean(grant),
      autoResume: (draft?.autoResume ?? (grant === 'auto')) && await chrome.permissions.contains(tiktokPermission),
      preparingAPI: Boolean(draft),
      preparationExpired: Boolean(draft && draft.expires <= Date.now())
    };
  }
  if (msg.action === 'clear') {
    await setWatches({});
    await setNetworkMode(config?.network && config.owner, null);
    if (!config?.network) await chrome.permissions.remove(tiktokPermission).catch(() => {});
    if (config?.format === 'cover' || config?.app) await chrome.permissions.remove(coverPermission).catch(() => {});
    await local.clear();
    await clearPause();
    return;
  }
  if (msg.action === 'setup') {
    const owner = username(msg.owner);
    const app = config?.app;
    if (app && (msg.url.trim() || msg.secret.trim() || msg.removeSecret)) throw Error('请先切回单群通道。');
    const url = msg.url.trim() ? webhookURL(msg.url) : config?.url;
    const changed = config?.owner !== owner || url !== config?.url;
    if (changed && library.pending) throw Error('请先处理原群的待发送记录。');
    const secret = msg.removeSecret ? '' : msg.secret.trim() || (config?.url === url ? config?.secret : '') || '';
    const network = msg.network === true;
    const format = msg.format ?? 'text';
    if (!['text', 'title', 'cover'].includes(format)) throw Error('未知消息格式。');
    if (app && format === 'text') throw Error('应用机器人请使用标题或封面卡片。');
    if (format === 'cover') {
      if (!app && (!url || url.startsWith('https://open.larksuite.com/'))) throw Error('封面卡片需要已配置的飞书群机器人。');
      await checkUploader();
    }
    await setNetworkMode(config?.network && config.owner, network && owner);
    await setWatches({});
    await clearPause();
    if (library.pending) await badge('!');
    await local.set({ config: { owner, url, secret, network, format, app, revision: crypto.randomUUID() },
      library: changed ? empty() : library });
    if (config?.format === 'cover' && format !== 'cover') {
      await chrome.permissions.remove(app ? { origins: coverPermission.origins } : coverPermission).catch(() => {});
    }
    return;
  }
  if (!config) throw Error('请先填写自己的 TikTok 用户名。');
  if (msg.action === 'switchChannel') {
    if (library.pending || msg.revision !== config.revision) throw Error('请先处理待确认批次并重新打开设置。');
    const info = msg.appId ? await recipients(msg.appId) : null;
    if (!info && msg.appId !== null) throw Error('请选择推送通道。');
    if ((config.app?.appId ?? null) === msg.appId) return;
    await setWatches({});
    await clearPause();
    config.app = info ? { appId: info.appId, name: info.appName, cutoverAt: Date.now() } : null;
    if (info && config.format !== 'cover') config.format = 'title';
    if (!info && (!config.url || config.url.startsWith('https://open.larksuite.com/'))) config.format = 'title';
    config.revision = crypto.randomUUID();
    delete library.imported;
    library.needsBaseline = ['favorites', 'likes'];
    await local.set({ config, library });
    return;
  }
  if (msg.action === 'test') {
    if (config.app) throw Error('请在应用机器人设置中只读检查群列表。');
    if (!config.url) throw Error('请先保存群机器人 Webhook。');
    return deliver(config, { kind: 'test', items: [] });
  }
  if (msg.action === 'stop') {
    await setWatches({});
    await clearPause();
    if (library.pending) await badge('!');
    return;
  }
  if (msg.action === 'retry' || msg.action === 'discard') {
    if (!library.pending || msg.batch !== library.pending.batch) throw Error('待发送记录已变更，请重新打开。');
    if (msg.action === 'retry') return send(config, library, library.pending);
    recordBatch(library, library.pending);
    library.pending = null;
    await local.set({ library });
    return badge(Object.keys(await pauses()).length ? '!' : '');
  }
  if (library.pending) throw Error('请先处理上次未确认的推送。');
  if (msg.action === 'resumeAPI') {
    if (msg.revision !== config.revision || !Number.isInteger(msg.tabId) ||
        !watchingAPI(watch) || watch.favorites?.tabId !== null) throw Error('任务已改变，请重新打开拾集。');
    await reconnect(watch, config, library, msg.tabId);
    return;
  }
  if (watchingAPI(watch)) {
    if (msg.action === 'tick') return;
    throw Error('登录态接口推送中。请先停止检查，再切换为网页模式。');
  }
  if (['prepareAPI', 'startAPI', 'recoveryChoice'].includes(msg.action)) return startPair(msg, config, library);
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
  const recordHistory = Boolean(config.app && (msg.action === 'baseline' || msg.action === 'watch'));
  const result = await scan(msg.tabId, config, msg.manualKind, null,
    format === 'cover' && (msg.action === 'send' || automatic), recordHistory);
  if (result.choose && msg.action === 'scan') return result;
  const { kind, items } = result;
  if (!kind || (msg.kind && msg.kind !== kind)) throw Error('已切换列表，请重新检查。');
  const delta = compare(library.needsBaseline?.includes(kind) ? [] : library[kind], items);
  // Find the boundary in this list first. A cross-list duplicate at the top
  // must not hide a genuinely new item just below it.
  const other = config.app && new Set(library[kind === 'likes' ? 'favorites' : 'likes']);
  const fresh = other ? delta.fresh.filter(item => !other.has(item.id)) : delta.fresh;
  const status = delta.status === 'many' && fresh.length <= batchLimit ? 'ok' : delta.status;
  if (msg.action === 'scan') return { ...result, status, fresh };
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
    const current = items.concat(result.older || []);
    remember(library, kind, current);
    if (library.imported) delete library.imported[kind];
    delete watch[kind];
    await setWatches(watch);
    await clearPause(kind);
    await local.set({ library });
    return { recorded: new Set(current.map(item => item.id)).size };
  }
  if (!config.url && !config.app) throw Error('请在设置中连接机器人。');
  if (config.app && (status === 'first' || status === 'gap')) throw Error('请先静默记录当前列表。');
  if (msg.action === 'watch' || automatic) {
    if (status !== 'ok') {
      const reason = status === 'many' ? '超过 10 条新增，请手动分批确认。' : '未找到已知视频，请手动核对列表。';
      await pause(kind, reason);
      throw Error('已停止自动推送。' + reason);
    }
    if (!result.automatic) throw Error('需要手动确认当前列表。');
    if (result.verifiedCount !== undefined && delta.fresh.length > result.verifiedCount) {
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
    if (recordHistory || (!fresh.length && delta.fresh.length)) {
      const seen = recordHistory ? items.slice(0, result.verifiedCount).concat(result.older) : delta.fresh;
      remember(library, kind, seen);
      await local.set({ library });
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
  // A manual send starts with the oldest batch to keep the remaining prefix discoverable.
  await publishFresh(config, library, kind, fresh.slice(-batchLimit));
}

async function publishFresh(config, library, kind, batch) {
  const appId = config.app?.appId;
  const route = appId ? { appId, createdAt: Date.now(), recipients: (await recipients(appId)).recipients } : {};
  if (appId && !route.recipients.length) throw Error('机器人还没有加入可投递的内部群，本批未发送。');
  const deliveryFormat = appId && singleVideoLink(batch) ? 'link' : (config.format || 'text');
  const batchItems = await prepareItems(batch, deliveryFormat, appId);
  await send(config, library, { batch: crypto.randomUUID(), kind, format: deliveryFormat, items: batchItems, ...route });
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
  if (sender.url !== chrome.runtime.getURL('popup.html') &&
      !(Object.hasOwn(names, msg?.kind) && sender.url === chrome.runtime.getURL('share.html') + '?kind=' + msg.kind &&
        ['sharePreview', 'shareCard'].includes(msg?.action)) &&
      !(sender.url === chrome.runtime.getURL('connect.html') && ['state', 'switchChannel'].includes(msg?.action))) return false;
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
// Do not block a user stopping the subscription while a network read is
// in flight. Check the run and round again under the same queue as all sends.
async function pollPair(initial) {
  const first = initial.favorites;
  const { config } = await local.get('config');
  let pages;
  let failure;
  try {
    if (!config?.app || !first?.run || first.revision !== config.revision || first.run !== initial.likes?.run ||
        first.tabId !== initial.likes.tabId) throw Error('请重新绑定两份列表。');
    pages = await fetchPair(first.tabId, config.owner, {
      favorites: first.request, likes: initial.likes.request
    });
  } catch (error) {
    failure = error;
  }
  return serial(async () => {
    const watch = await watches();
    if (!watchingAPI(watch) || watch.favorites?.run !== first?.run || watch.favorites?.rounds !== first?.rounds) return;
    const { library, config: current } = await local.get(['library', 'config']);
    if (!current?.app || current.revision !== config?.revision || library?.pending) return stopPair('请核对配置和待确认的批次。');
    if (failure) {
      if (failure.closed) return movePair(watch, null);
      const count = (first?.failures || 0) + 1;
      if (!failure.transient || count >= 3) return stopPair(failure.message);
      for (const kind of kinds) {
        watch[kind].failures = count;
        watch[kind].warning = '请求失败 ' + count + ' 次，下轮重试';
      }
      return setWatches(watch);
    }
    try {
      await assertProfile(first.tabId, config.owner);
      const seen = new Set([...library.favorites, ...library.likes]);
      const batches = {};
      for (const kind of kinds) {
        batches[kind] = beforePreviousHead(kind, watch[kind].head, pages[kind], seen);
        for (const item of batches[kind]) seen.add(item.id);
      }
      // A successful message is committed before the next category can send.
      // Never move the cursor for a failed or unacknowledged batch.
      for (const kind of kinds) {
        if (batches[kind].length) await publishFresh(current, library, kind, batches[kind]);
      }
      const checked = Date.now();
      for (const kind of kinds) {
        const task = watch[kind];
        delete task.failures;
        delete task.warning;
        delete task.reconnecting;
        task.rounds++;
        task.checked = checked;
        task.head = pages[kind].map(item => item.id);
        remember(library, kind, pages[kind]);
      }
      await local.set({ library });
      await setWatches(watch);
    } catch (error) {
      if (error.closed && !library.pending) return movePair(watch, null);
      await stopPair(error.message);
    }
  });
}

chrome.alarms.onAlarm.addListener(async event => {
  if (event.name !== alarm) return;
  await trusted;
  const initial = await watches();
  if (initial.favorites?.source === 'API' && initial.favorites.tabId === null) {
    if (!initial.favorites.autoResume) return;
    const ready = await serial(async () => {
      const watch = await watches();
      if (watch.favorites?.run !== initial.favorites.run) return;
      const { config, library } = await local.get(['config', 'library']);
      return reconnect(watch, config, library);
    });
    if (ready) return pollPair(ready);
    return;
  }
  if (watchingAPI(initial)) return pollPair(initial);
  return serial(async () => {
    const current = await watches();
    if (watchingAPI(current)) return;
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
  const { apiDraft } = await session.get('apiDraft');
  if (apiDraft?.tabId === tabId && apiDraft.expires > Date.now()) {
    const { config } = await local.get('config');
    if (config?.app && config.revision === apiDraft.revision) {
      // A navigation destroys the observer. A later click can also restore
      // it if Chrome did not yet allow injection when the tab finished loading.
      await restorePreparation(tabId, config.owner, apiDraft.expires).catch(() => {});
    }
  }
  const watch = await watches();
  if (watch.favorites?.reconnecting && watch.favorites.tabId === tabId) return pollPair(watch);
  const entry = Object.entries(watch).find(([, task]) => task.tabId === tabId && task.refreshingAt);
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
  const { apiDraft } = await session.get('apiDraft');
  if (apiDraft?.tabId === tabId) await session.set({ apiDraft: null });
  const watch = await watches();
  const kind = Object.keys(watch).find(k => watch[k].tabId === tabId);
  if (kind && watchingAPI(watch)) return movePair(watch, null);
  if (kind) await pause(kind, '标签页已关闭，请重新打开并开启自动推送。');
}));
