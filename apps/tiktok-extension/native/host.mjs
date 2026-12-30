// Chrome launches one process per sendNativeMessage. Accept a thumbnail, never a URL,
// path, webhook or arbitrary CLI arguments. Keep the CLI's diagnostics off stdout.
import { readSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { endianness } from 'node:os';

function readBytes(size) {
  if (size < 1 || size > 1500000) throw Error();
  const buf = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const n = readSync(0, buf, offset, size - offset);
    if (!n) throw Error();
    offset += n;
  }
  return buf;
}

function handle() {
  const { origin, cli } = JSON.parse(readFileSync(new URL('settings.json', import.meta.url), 'utf8'));
  if (process.argv[2] !== origin || endianness() !== 'LE') throw Error();
  const request = JSON.parse(readBytes(readBytes(4).readUInt32LE()).toString('utf8'));
  if (request.type === 'ping') {
    const result = spawnSync(cli, ['--version'], { timeout: 3000, stdio: 'ignore' });
    return { ready: result.status === 0 };
  }
  if (request.type !== 'upload' || typeof request.image !== 'string') throw Error();
  const image = Buffer.from(request.image, 'base64');
  if (image.length < 16 || image.length > 1024 * 1024 || image.toString('base64') !== request.image ||
      !(image.readUIntBE(0, 3) === 0xffd8ff || image.readUInt32BE() === 0x89504e47)) throw Error();
  const result = spawnSync(cli, ['im', 'images', 'create', '--as', 'bot', '--data', '{"image_type":"message"}',
    '--file', 'image=-', '--format', 'json'], {
    input: image, encoding: 'utf8', timeout: 10000, maxBuffer: 65536, killSignal: 'SIGKILL'
  });
  if (result.status !== 0) throw Error();
  const key = JSON.parse(result.stdout)?.data?.image_key;
  if (typeof key !== 'string' || !/^img_[\w-]{6,160}$/.test(key)) throw Error();
  return { imageKey: key };
}

let response;
try { response = handle(); } catch { response = { error: 'cover_unavailable' }; }
const json = Buffer.from(JSON.stringify(response));
const size = Buffer.alloc(4);
size.writeUInt32LE(json.length);
process.stdout.write(Buffer.concat([size, json]));
