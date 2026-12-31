import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { joinedGroups, publishJoined } from '../application/joined-groups.mjs';

// Never accept a profile, an executable, a raw message or a URL from a page.
export function localApplication({ appId, appName, cli }, run = spawnSync) {
  if (!/^cli_[a-zA-Z0-9]{5,60}$/.test(appId) || !appName) throw Error();
  const profile = 'shiji-' + appId;
  const args = ['--profile', profile];
  function invoke(command, input) {
    const result = run(cli, command, {
      input, encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL'
    });
    if (result.status !== 0) throw Error();
    return result.stdout;
  }
  function asBot(command) {
    const result = JSON.parse(invoke([...args, ...command, '--as', 'bot', '--format', 'json']));
    if (!result.ok || result.identity !== 'bot' || !result.data) throw Error();
    return result.data;
  }
  function checkProfile() {
    const me = JSON.parse(invoke([...args, 'whoami', '--as', 'bot']));
    if (me.appId !== appId || me.profile !== profile || me.brand !== 'feishu' ||
        me.identity !== 'bot' || me.available !== true) throw Error();
    return args;
  }
  const names = new Map();
  const bot = {
    appId,
    async listPage(page) {
      const data = asBot(['im', '+chat-list', '--types', 'group', '--page-size', '100',
        ...(page ? ['--page-token', page] : [])]);
      for (const chat of data.chats || []) names.set(chat.chat_id, chat.name);
      return { items: data.chats === null && data.has_more === false ? [] : data.chats,
        has_more: data.has_more, page_token: data.page_token };
    },
    async sendMessage(chat, type, content, uuid) {
      return asBot(['im', '+messages-send', '--chat-id', chat, '--msg-type', type,
        '--content', content, '--idempotency-key', uuid]);
    }
  };
  // Only hashes, group IDs and receipts are stored here. Job IDs are validated
  // by publishJoined before load/save and are scoped to this application.
  function checkpoint(key) {
    const [id, batch] = key.split('/');
    return new URL('../receipt-' + id + '-' + batch + '.json', import.meta.url);
  }
  const service = {
    getBotIdentity() { checkProfile(); return bot; },
    load(key) {
      try { return JSON.parse(readFileSync(checkpoint(key), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
    save(key, value) {
      const dst = checkpoint(key);
      const tmp = new URL(dst.href + '.' + randomUUID());
      writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, dst);
    }
  };
  return {
    checkProfile,
    async handle(req) {
      if (req.type !== 'appInfo' && req.appId !== appId) throw Error();
      if (req.type === 'bind' || req.type === 'appInfo') {
        const profiles = JSON.parse(invoke(['profile', 'list']));
        const existing = profiles.find(p => p.name === profile);
        if (req.type === 'bind') {
          if (existing || profiles.some(p => p.appId === appId) ||
              typeof req.secret !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(req.secret)) throw Error();
          invoke(['profile', 'add', '--name', profile, '--app-id', appId, '--brand', 'feishu',
            '--app-secret-stdin'], req.secret + '\n');
          invoke([...args, 'config', 'strict-mode', 'bot']);
        } else if (!existing) return { appId, appName, bound: false };
      }
      checkProfile();
      if (['bind', 'appInfo', 'groups'].includes(req.type)) {
        const recipients = [...await joinedGroups(bot)];
        return { appId, appName, bound: true, recipients, names: recipients.map(id => names.get(id) || id) };
      }
      if (req.type !== 'publish' || req.job?.appId !== appId || !Array.isArray(req.job.recipients)) throw Error();
      const result = await publishJoined({ appId, enabled: true, webhookActive: false,
        cutoverAt: req.cutoverAt }, req.job, service);
      return { appId, delivered: result.sent.length, skipped: result.skipped.length };
    }
  };
}
