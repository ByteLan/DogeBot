import { writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';

const port = process.env.DOGEBOT_DEBUG_PORT || '19222';
const token = process.env.DOGEBOT_DEBUG_TOKEN || '';
const baseUrl = `http://127.0.0.1:${port}`;

function headers(extra = {}) {
  return {
    ...(token ? { 'x-debug-token': token } : {}),
    ...extra
  };
}

async function requestJson(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: headers(options.headers || {})
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    console.error(`HTTP ${res.status}`, data);
    process.exit(1);
  }
  return data;
}

function parseJsonArg(raw, fallback = {}) {
  if (!raw) return fallback;
  return JSON.parse(raw);
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = 'true';
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printJson(data) {
  console.log(JSON.stringify(data, null, 2));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd) {
    console.error('Usage: node scripts/debug-cli.mjs <command> [args...]');
    process.exit(1);
  }

  const { flags, positional } = parseFlags(rest);

  switch (cmd) {
    case 'health':
      printJson(await requestJson('/health'));
      return;
    case 'windows':
      printJson(await requestJson('/windows'));
      return;
    case 'open-douyin': {
      const body = {};
      if (flags.partition) body.partition = flags.partition;
      if (flags.url) body.url = flags.url;
      if (flags.hidden === 'true') body.hidden = true;
      printJson(await requestJson('/windows/open-douyin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }));
      return;
    }
    case 'navigate': {
      const [winId, url] = positional;
      printJson(await requestJson(`/windows/${winId}/navigate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      }));
      return;
    }
    case 'eval': {
      const [winId, ...exprParts] = positional;
      const expression = exprParts.join(' ');
      printJson(await requestJson(`/windows/${winId}/eval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expression })
      }));
      return;
    }
    case 'dom-query': {
      const [winId, jsonArg] = positional;
      printJson(await requestJson(`/windows/${winId}/dom/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parseJsonArg(jsonArg, {}))
      }));
      return;
    }
    case 'dom-snapshot': {
      const [winId, jsonArg] = positional;
      printJson(await requestJson(`/windows/${winId}/dom/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parseJsonArg(jsonArg, {}))
      }));
      return;
    }
    case 'click': {
      const [winId, jsonArg] = positional;
      printJson(await requestJson(`/windows/${winId}/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parseJsonArg(jsonArg, {}))
      }));
      return;
    }
    case 'type': {
      const [winId, ...textParts] = positional;
      printJson(await requestJson(`/windows/${winId}/type`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: textParts.join(' ') })
      }));
      return;
    }
    case 'screenshot': {
      const [winId, outPath] = positional;
      const res = await fetch(`${baseUrl}/windows/${winId}/screenshot`, { headers: headers() });
      if (!res.ok) {
        console.error(`HTTP ${res.status}`, await res.text());
        process.exit(1);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(outPath, buf);
      printJson({ ok: true, outPath, bytes: buf.length });
      return;
    }
    case 'cdp': {
      const [winId, method, paramsArg] = positional;
      printJson(await requestJson(`/windows/${winId}/cdp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params: parseJsonArg(paramsArg, undefined) })
      }));
      return;
    }
    case 'capture-start': {
      printJson(await requestJson('/capture/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parseJsonArg(positional[0], {}))
      }));
      return;
    }
    case 'capture-stop':
      printJson(await requestJson('/capture/stop', { method: 'POST' }));
      return;
    case 'capture-clear':
      printJson(await requestJson('/capture/clear', { method: 'POST' }));
      return;
    case 'capture-status':
      printJson(await requestJson('/capture/status'));
      return;
    case 'http': {
      const qs = new URLSearchParams();
      if (flags.url) qs.set('urlContains', flags.url);
      if (flags.method) qs.set('method', flags.method);
      if (flags.status) qs.set('status', flags.status);
      if (flags.type) qs.set('resourceType', flags.type);
      if (flags.windowId) qs.set('windowId', flags.windowId);
      if (flags.limit) qs.set('limit', flags.limit);
      if (flags.body === 'true') qs.set('includeBody', 'true');
      const query = qs.toString();
      printJson(await requestJson(`/capture/http${query ? `?${query}` : ''}`));
      return;
    }
    case 'http-body': {
      const [requestId] = positional;
      printJson(await requestJson(`/capture/http/${encodeURIComponent(requestId)}`));
      return;
    }
    case 'ws': {
      const qs = new URLSearchParams();
      if (flags.windowId) qs.set('windowId', flags.windowId);
      const query = qs.toString();
      printJson(await requestJson(`/capture/ws${query ? `?${query}` : ''}`));
      return;
    }
    case 'im-payloads': {
      const { readGroupPayloads } = await import('../dist/shared/debug-im.js');
      const qs = new URLSearchParams({
        direction: 'received', opcode: '2', urlContains: 'frontier-im.douyin.com',
        includePayload: 'true', limit: '1000'
      });
      if (flags.windowId) qs.set('windowId', flags.windowId);
      let since = Number(flags.sinceSeq || 0);
      const follow = flags.follow === 'true';
      do {
        const { capture } = await requestJson('/capture/status');
        if (capture.nextWsSeq <= since) since = 0;
        qs.set('sinceSeq', String(since));
        const { items } = await requestJson(`/capture/ws/frames?${qs}`);
        for (const frame of items) {
          since = frame.seq;
          try {
            const records = readGroupPayloads(frame, gunzipSync, flags.group);
            for (const record of records) {
              console.log(JSON.stringify(record));
            }
          } catch (error) {
            console.error(`[im-payloads] seq=${frame.seq}: ${error.message}`);
          }
        }
        if (!follow) return;
        if (!capture.active) throw new Error('请先用 capture-start 开启抓包');
        await delay(500);
      } while (follow);
      return;
    }
    case 'ws-frames': {
      const qs = new URLSearchParams();
      if (flags.windowId) qs.set('windowId', flags.windowId);
      if (flags.requestId) qs.set('requestId', flags.requestId);
      if (flags.url) qs.set('urlContains', flags.url);
      if (flags.direction) qs.set('direction', flags.direction);
      if (flags.opcode) qs.set('opcode', flags.opcode);
      if (flags.sinceSeq) qs.set('sinceSeq', flags.sinceSeq);
      if (flags.limit) qs.set('limit', flags.limit);
      if (flags.payload === 'true') qs.set('includePayload', 'true');
      const query = qs.toString();
      printJson(await requestJson(`/capture/ws/frames${query ? `?${query}` : ''}`));
      return;
    }
    case 'ws-frame': {
      const [seq] = positional;
      printJson(await requestJson(`/capture/ws/frames/${seq}`));
      return;
    }
    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
