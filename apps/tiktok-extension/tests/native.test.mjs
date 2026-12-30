import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';

test.skipIf(process.platform === 'win32' || endianness() !== 'LE')(
  '原生助手只服务指定扩展，只给模拟应用传图片字节，不回传命令行输出', t => {
    const root = mkdtempSync(join(tmpdir(), 'cover-host-'));
    t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const origin = 'chrome-extension://' + 'a'.repeat(32) + '/';
    // Use Node as the CLI so the fixture never needs to execute a downloaded
    // or newly generated binary. "node im ..." runs only this local script.
    const cli = process.execPath;
    const entry = join(root, 'host.mjs');
    copyFileSync(new URL('../native/host.mjs', import.meta.url), entry);
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ cli, origin }));
    writeFileSync(join(root, 'im'), `
      const fs = require('node:fs');
      fs.appendFileSync('calls', ['im', ...process.argv.slice(2)].join(' ') + '\\n');
      fs.writeFileSync('image', fs.readFileSync(0));
      console.error('private-diagnostic');
      console.log(JSON.stringify({ data: { image_key: 'img_mock_cover', ignored: 1 } }));
    `);
    function invoke(message, sender = origin) {
      const data = Buffer.from(JSON.stringify(message));
      const size = Buffer.alloc(4);
      size.writeUInt32LE(data.length);
      const result = spawnSync(process.execPath, [entry, sender], {
        cwd: root, input: Buffer.concat([size, data]), timeout: 10000
      });
      assert.equal(result.status, 0, result.error?.message);
      assert.equal(result.stderr.length, 0);
      assert.equal(result.stdout.readUInt32LE(), result.stdout.length - 4);
      return JSON.parse(result.stdout.subarray(4).toString());
    }
    const bytes = Buffer.from('ffd8ff' + '01'.repeat(20), 'hex');
    const message = { type: 'upload', image: bytes.toString('base64') };
    const denied = { error: 'cover_unavailable' };
    assert.deepEqual(invoke({ type: 'ping' }), { ready: true });
    assert.deepEqual(invoke(message, origin.replace('aaa', 'bbb')), denied);
    assert.deepEqual(invoke({ type: 'upload', url: 'https://example.invalid/a.jpg' }), denied);
    assert.deepEqual(invoke({ ...message, image: 'not-a-picture' }), denied);
    assert.deepEqual(invoke(message), { imageKey: 'img_mock_cover' });
    assert.deepEqual(readFileSync(join(root, 'image')), bytes);
    assert.equal(readFileSync(join(root, 'calls'), 'utf8'),
      'im images create --as bot --data {"image_type":"message"} --file image=- --format json\n');
  }, 20000
);
