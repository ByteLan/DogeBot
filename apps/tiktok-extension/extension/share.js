import { names } from './core.mjs';

const kind = new URLSearchParams(location.search).get('kind');
if (!Object.hasOwn(names, kind)) throw Error('请先选择列表。');
const label = names[kind];
document.title = '拾集 · 单次分享' + label;
document.querySelector('h1').textContent = '单次分享' + label;
const el = id => document.getElementById(id);
let snapshot;
function target() {
  const chat = el('recipient').value;
  el('chatId').textContent = chat;
  el('send').disabled = !chat;
  el('send').textContent = snapshot.format === 'link' ? '发送单条视频分享链接' : '发送本张卡片 · ' + snapshot.titles.length + ' 条' + label;
}

async function call(action, data = {}) {
  const result = await chrome.runtime.sendMessage({ action, kind, ...data });
  if (result?.error) throw Error(result.error);
  return result.data;
}
async function preview() {
  el('card').hidden = true;
  snapshot = await call('sharePreview');
  el('heading').textContent = snapshot.appName;
  el('summary').textContent = snapshot.format === 'link' ? '单条视频只发一个链接，预览由飞书生成。' :
    '已加载 ' + snapshot.total + ' 条' + label + '，剩余 ' + snapshot.count + ' 条，共 ' +
    snapshot.cards + ' 张待发送。本张含 ' + snapshot.titles.length + ' 条' +
    (snapshot.format === 'cover' ? '，已识别 ' + snapshot.covers + ' 张封面。' : '。');
  const selector = el('recipient');
  selector.replaceChildren(new Option('请选择接收群', ''));
  for (const { id, name } of snapshot.groups) selector.add(new Option(name, id));
  selector.value = snapshot.locked || (snapshot.groups.length === 1 ? snapshot.groups[0].id : '');
  selector.disabled = !!snapshot.locked;
  el('titles').replaceChildren(...snapshot.titles.map(title => {
    const li = document.createElement('li');
    li.textContent = title;
    return li;
  }));
  target();
  el('card').hidden = false;
}
async function act(send) {
  el('preview').disabled = el('send').disabled = true;
  el('recipient').disabled = true;
  el('notice').classList.remove('error');
  el('notice').textContent = send ? '核对收件群并准备卡片中，请勿重复操作…' : '正在检查…';
  let receipt = '';
  try {
    if (send) {
      const result = await call('shareCard', { nonce: snapshot.nonce, chat: el('recipient').value });
      receipt = '飞书已确认接收本批 ' + result.sent + ' 条' + label + '。';
      if (!result.remaining) {
        el('card').hidden = true;
        el('notice').textContent = receipt + '本页 ' + snapshot.total + ' 条分享完成，自动推送已关闭。';
        return;
      }
    }
    await preview();
    el('notice').textContent = receipt || '预览中，尚未发送本张卡片。';
  } catch (err) {
    el('card').hidden = true;
    el('notice').classList.add('error');
    el('notice').textContent = receipt + err.message;
  } finally { el('preview').disabled = false; }
}
el('recipient').onchange = target;
el('send').onclick = () => act(true);
el('preview').onclick = () => act(false);
act(false);
