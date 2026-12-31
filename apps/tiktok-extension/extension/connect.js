import { host } from './covers.mjs';

const el = id => document.getElementById(id);
let state, app;
async function worker(action, fields = {}) {
  const result = await chrome.runtime.sendMessage({ action, ...fields });
  if (result?.error) throw Error(result.error);
  return result.data;
}

async function inspect(request = { type: 'appInfo' }) {
  el('details').hidden = true;
  el('shareLikes').hidden = el('share').hidden = true;
  el('restore').hidden = true;
  state = await worker('state');
  el('restore').hidden = !state.app;
  const result = await chrome.runtime.sendNativeMessage(host, request).catch(() => null);
  if (!result?.appId || !result.appName || (result.bound && !Array.isArray(result.recipients))) {
    throw Error('无法核实应用。请检查助手安装参数、机器人身份和查看群信息权限。');
  }
  app = result;
  const active = state.app?.appId === app.appId;
  el('name').textContent = app.appName;
  el('appId').textContent = app.appId;
  el('details').hidden = false;
  el('bind').hidden = app.bound;
  el('ready').hidden = !app.bound;
  el('enable').hidden = active || !!state.pending;
  el('share').hidden = !active || !state.shareKinds.includes('favorites');
  el('shareLikes').hidden = !active || !state.shareKinds.includes('likes');
  el('groups').textContent = app.bound ? '已加入 ' + app.recipients.length + ' 个可投递的内部群' : '';
  el('notice').textContent = active ? '当前使用此应用 · 自动推送' + (Object.keys(state.watch).length ? '已开启' : '已关闭') :
    state.pending ? '请先处理待确认批次。' : app.bound ? '已验证应用身份，尚未切换推送通道。' : '核对应用 ID 后绑定机器人。';
}
async function switchChannel(appId) {
  await worker('switchChannel', { appId, revision: state.revision });
  if (!appId) {
    el('details').hidden = el('restore').hidden = el('shareLikes').hidden = el('share').hidden = true;
    el('notice').textContent = '已切回单群通道，自动推送已关闭。';
  } else await inspect();
}

function handle(fn) {
  return async () => {
    const buttons = document.querySelectorAll('button');
    buttons.forEach(b => { b.disabled = true; });
    el('notice').classList.remove('error');
    el('notice').textContent = '正在核对…';
    try { await fn(); }
    catch (err) {
      el('notice').classList.add('error');
      el('notice').textContent = err.message;
    } finally { buttons.forEach(b => { b.disabled = false; }); }
  };
}
el('refresh').onclick = handle(() => inspect());
el('add').onclick = handle(async () => {
  const secret = el('credential').value.trim();
  el('credential').value = '';
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(secret)) throw Error('请检查应用密钥格式。');
  await inspect({ type: 'bind', appId: app.appId, secret });
});
el('enable').onclick = handle(() => switchChannel(app.appId));
el('restore').onclick = handle(() => switchChannel(null));
handle(() => inspect())();
