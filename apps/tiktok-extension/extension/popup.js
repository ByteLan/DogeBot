import { batchLimit, names, username, webhookURL } from './core.mjs';
import { tiktokPermission } from './network.mjs';
import { coverPermission } from './covers.mjs';

const el = id => document.getElementById(id);
const show = (id, flag = true) => { el(id).hidden = !flag; };
const text = (id, message) => { el(id).textContent = message; };
const formats = { text: '视频链接', title: '标题卡片', cover: '封面卡片' };
const updateFormat = () => show('formatHint', el('format').value === 'cover');
el('format').addEventListener('change', updateFormat);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
let state;
let snapshot;
let context;

function updateRefreshHint() {
  text('refreshHint', el('refresh').value === '0'
    ? '手机上的操作要等网页更新后才能看到。'
    : '请把此页留在后台。刷新后会尝试重新选择列表，正在使用或播放声音时跳过刷新。');
}
el('refresh').addEventListener('change', updateRefreshHint);

function taskLabel(kind, task) {
  const time = new Date(task.checked).toLocaleTimeString('zh-CN', { hour12: false });
  const mode = task.refreshMinutes ? task.refreshMinutes + ' 分钟刷新' : '只检查';
  const info = task.refreshingAt ? '正在刷新网页' : task.deferred ? '等待空闲后台页' : '上次检查 ' + time;
  return names[kind] + ' · ' + (task.source || 'DOM') + ' · ' + mode + ' · ' + info;
}

async function call(action, fields = {}) {
  const result = await chrome.runtime.sendMessage({ action, tabId: tab?.id, ...fields });
  if (result?.error) throw Error(result.error);
  return result?.data;
}
function notice(message, error = false) {
  text('notice', message);
  el('notice').classList.toggle('error', error);
  show('notice', Boolean(message));
}
function displaySettings(open) {
  show('settings', open);
  show('home', !open);
  show('toggle', Boolean(state.owner));
  text('toggle', open ? '返回' : '设置');
  show('clear', Boolean(state.owner));
  el('owner').value = state.owner || '';
  el('network').checked = state.network;
  el('format').value = state.format;
  updateFormat();
  el('url').value = el('secret').value = '';
  el('url').placeholder = state.destination ? state.destination + '，留空保留' : '可留空，仅本地预览';
  el('secret').placeholder = state.signed ? '已设置，留空保留原群密钥' : '开启签名校验时填写';
  el('removeSecret').checked = false;
  show('removeWrap', state.signed);
}
function review(title, explanation, items) {
  show('start', false);
  show('choose', false);
  show('review');
  show('source', false);
  show('back');
  for (const id of ['send', 'watchOptions', 'baseline', 'retry', 'discard']) show(id, false);
  text('summary', title);
  text('explain', explanation);
  el('links').replaceChildren(...items.map(item => {
    const link = document.createElement('a');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = item.url.slice('https://www.tiktok.com/'.length);
    if (item.title) {
      const caption = document.createElement('span');
      caption.textContent = item.title;
      link.prepend(caption);
    }
    const li = document.createElement('li');
    li.append(link);
    return li;
  }));
}
async function load(message = '') {
  notice(message);
  state = await call('state');
  displaySettings(!state.owner);
  if (!state.owner) return;
  text('user', '@' + state.owner);
  text('target', state.destination || '仅本地预览');
  text('delivery', (formats[state.format] || formats.text) +
    (Object.keys(state.watch).length ? ' · 自动推送已开启' : ' · 自动推送已关闭') +
    (state.format === 'cover' && state.missingCovers ? ' · 上批有 ' + state.missingCovers + ' 条无封面' : ''));
  for (const key of ['favorites', 'likes', 'sent']) text(key, state[key]);
  const tasks = Object.entries(state.watch).map(([kind, watch]) => taskLabel(kind, watch));
  const pauses = Object.entries(state.paused).map(([kind, reason]) => names[kind] + '已暂停。' + reason);
  show('paused', pauses.length > 0);
  text('paused', pauses.join('\n'));
  show('watching', tasks.length > 0);
  text('watchText', tasks.join('\n'));
  show('test', Boolean(state.destination));
  show('back', false);
  show('start');
  show('review', false);
  show('choose', false);
  const job = state.pending;
  if (job) {
    review(names[job.kind] + ' · ' + job.items.length + ' 条待确认', '上次发送未确认。先查看群消息，已送达时请跳过，避免重复。', job.items);
    show('retry');
    show('discard');
    show('back', false);
  }
}
async function scan(manualKind) {
  notice('');
  const result = await call('scan', { manualKind });
  if (result.choose) {
    show('start', false);
    show('review', false);
    show('choose');
    show('back');
    return;
  }
  snapshot = result;
  const { kind, items, fresh, automatic, status } = result;
  context = { manualKind, kind, preview: items.map(item => item.id), previewUrls: items.map(item => item.url), count: fresh.length };
  const heading = names[kind] + ' · ';
  const batch = fresh.slice(-batchLimit);
  context.format = state.format;
  context.revision = state.revision;
  context.contents = batch.map(item => [item.url, item.title]);
  if (status === 'first') {
    review(heading + '首次记录 ' + items.length + ' 条', '请核对来源。已有内容只记录在本机，不会发送到群里。', items);
  } else if (status === 'gap') {
    review(heading + '未找到已记录的视频', '请确认已回到顶部。你也可以将当前列表全部记为已读，本次不会推送。', items);
  } else if (fresh.length) {
    let info = status === 'many' ? '一次最多推送 10 条，从较早的新增开始。发送后请再次检查。' : '请核对以下链接。全群成员都可以看到推送。';
    if (state.format === 'cover') info += '发送时上传封面，缺图时保留标题和链接。';
    if (!state.destination) info = '仅本地预览。连接群机器人后需重新记录当前列表。';
    review(heading + '发现 ' + fresh.length + ' 条新增', info, batch);
    text('send', '发送 ' + batch.length + ' 条到 ' + state.destination);
    show('send', Boolean(state.destination));
  } else {
    const binding = state.watch[kind]?.tabId === tab.id;
    const canWatch = automatic && state.destination && !binding;
    let info = '本次由你手动确认来源，无法自动推送。下次请再次检查。';
    if (automatic && !state.destination) info = '当前仅本地预览。请在设置中连接群机器人后再开启推送。';
    if (binding) info = '此页已开启自动推送。关闭标签页会停止检查。';
    if (canWatch) info = '每分钟检查一次，新增作品将以' + formats[state.format] + '推送。关闭标签页即停止。';
    review(heading + '暂无新增', info, []);
    show('watchOptions', Boolean(canWatch));
    el('refresh').value = '0';
    updateRefreshHint();
  }
  show('baseline', status === 'first' || status === 'gap' || fresh.length > 0);
  text('source', result.source === 'DOM'
    ? (state.network ? '网页链接 · 没有匹配的新响应' : '网页链接 · DOM')
    : '接口响应 · ' + result.source + (automatic ? ' · 已核对页面' : ' · 仅手动确认'));
  show('source');
  el('baseline').classList.toggle('primary', status === 'first');
}
function action(id, operation, event = 'click') {
  el(id).addEventListener(event, async e => {
    e.preventDefault();
    const buttons = document.querySelectorAll('button');
    buttons.forEach(b => { b.disabled = true; });
    try { await operation(); }
    catch (error) {
      if (['send', 'retry', 'watch', 'baseline'].includes(id)) await load();
      notice(error.message, true);
    } finally { buttons.forEach(b => { b.disabled = false; }); }
  });
}
action('toggle', () => { notice(''); displaySettings(el('settings').hidden); });
action('settings', async () => {
  const owner = username(el('owner').value);
  const url = el('url').value.trim();
  if (url) webhookURL(url);
  if (state.owner && (url || owner !== state.owner) &&
    !confirm('更换账号或群地址会重置已记录的视频。确认保存？')) return;
  const network = el('network').checked;
  const format = el('format').value;
  const permissions = format === 'cover' ? coverPermission.permissions : [];
  const origins = [...(network ? tiktokPermission.origins : []), ...(format === 'cover' ? coverPermission.origins : [])];
  if (origins.length && !await chrome.permissions.request({ permissions, origins })) {
    throw Error('未获得所选权限，未保存设置。可选择视频链接或标题卡片，并关闭接口监听。');
  }
  await call('setup', { owner, url, secret: el('secret').value,
    removeSecret: el('removeSecret').checked, network, format });
  await load(network ? '已保存。请刷新个人主页，再切换到收藏或点赞。' : '已保存。请在个人主页检查列表。');
}, 'submit');
action('clear', async () => {
  if (!confirm('清除账号、机器人配置、历史和待发送记录，并停止自动检查？')) return;
  await call('clear');
  await load('本地数据已清除。');
});
action('scan', () => scan());
action('back', () => load());
action('test', async () => {
  if (!confirm('向 ' + state.destination + ' 发送一条真实测试消息？消息不含用户名或视频。')) return;
  await call('test');
  await load('机器人已接收测试消息。请检查是否发到预期的群。');
});
action('fav', () => scan('favorites'));
action('like', () => scan('likes'));
action('baseline', async () => {
  if (snapshot.status !== 'first' && !confirm('确认跳过本页所有视频？这些视频不会再作为本组新增推送。')) return;
  await call('baseline', context);
  await load('已静默记录，没有发送消息。');
  if (snapshot.automatic && state.destination) {
    const saved = snapshot;
    await scan();
    if (snapshot !== saved && snapshot.kind === saved.kind && snapshot.status === 'ok' && !snapshot.fresh.length) {
      text('summary', names[saved.kind] + ' · 已静默记录 ' + saved.items.length + ' 条');
    }
  }
});
action('send', async () => {
  await call('send', context);
  await load('群机器人已确认接收。');
});
action('watch', async () => {
  const refreshMinutes = Number(el('refresh').value);
  const mode = refreshMinutes ? '每 ' + refreshMinutes + ' 分钟刷新后台标签页，并尝试重新选择该列表。' : '只检查已加载的内容。';
  if (!confirm('将 @' + state.owner + ' 的新增' + names[context.kind] + '以' + formats[state.format] + '自动发到 ' + state.destination + '？\n' + mode)) return;
  await call('watch', { ...context, refreshMinutes });
  await load(refreshMinutes ? '自动推送已开启。请把此标签页留在后台。' : '自动推送已开启。保持该列表打开，等网页更新后检查。');
});
action('stop', async () => { await call('stop'); await load('已停止所有自动检查。'); });
action('retry', async () => { await call('retry', { batch: state.pending.batch }); await load('群机器人已确认接收。'); });
action('discard', async () => { await call('discard', { batch: state.pending.batch }); await load('已跳过本批。'); });
load().catch(err => notice(err.message, true));
