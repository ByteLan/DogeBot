import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const id = process.argv[2];
if (process.platform !== 'darwin' || !/^[a-p]{32}$/.test(id)) {
  throw Error('请在 macOS 上提供 Chrome 扩展详情页显示的 32 位拾集 ID。');
}
const node = realpathSync(process.execPath);
if (/\s/.test(node)) throw Error('请选择路径没有空格的 Node.js。');
const entry = realpathSync(execFileSync('/usr/bin/which', ['lark-cli'], { encoding: 'utf8' }).trim());
const cli = entry.endsWith('/scripts/run.js') ? join(dirname(entry), '..', 'bin', 'lark-cli') : entry;
execFileSync(cli, ['--version'], { stdio: 'ignore', timeout: 5000 });
const origin = 'chrome-extension://' + id + '/';
const support = join(homedir(), 'Library', 'Application Support');
const root = join(support, 'DogeBot', 'TikTokCover');
const name = 'com.dogebot.tiktok_cover';
const hosts = join(support, 'Google', 'Chrome', 'NativeMessagingHosts');
const manifest = join(hosts, name + '.json');
const path = join(root, 'host.mjs');
if (existsSync(manifest)) {
  const saved = JSON.parse(readFileSync(manifest, 'utf8'));
  if (saved.path !== path || saved.allowed_origins?.length !== 1 || saved.allowed_origins[0] !== origin) {
    throw Error('已有其他安装或扩展 ID，未覆盖。');
  }
}
function put(file, contents, mode = 0o600) {
  const tmp = file + '.' + process.pid;
  writeFileSync(tmp, contents, { flag: 'wx', mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}
mkdirSync(root, { recursive: true, mode: 0o700 });
mkdirSync(hosts, { recursive: true, mode: 0o700 });
put(join(root, 'settings.json'), JSON.stringify({ cli, origin }));
put(path, '#!' + node + '\n' + readFileSync(new URL('host.mjs', import.meta.url), 'utf8'), 0o700);
put(manifest, JSON.stringify({
  name, description: '拾集 · 飞书消息封面上传', path, type: 'stdio', allowed_origins: [origin]
}, null, 2));
console.log('已安装拾集封面上传助手，仅允许 ' + origin);
