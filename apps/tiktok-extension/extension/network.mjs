const registration = 'dogebot-tiktok-lists';
export const tiktokPermission = { origins: ['https://www.tiktok.com/*'] };

export function profileMatches(owner) {
  return ['', '/', '?*', '/?*'].map(suffix => 'https://www.tiktok.com/@' + owner + suffix);
}

// MAIN can see page data but never receives an extension API, Webhook or signing key.
export async function setNetworkMode(previous, next) {
  if (!previous && !next) return;
  const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [registration] });
  if (next && !await chrome.permissions.contains(tiktokPermission)) {
    throw Error('未获得 TikTok 站点权限，请重新授权或关闭接口监听。');
  }
  if (next) {
    const config = {
      id: registration, matches: profileMatches(next), js: ['list-hook.js'],
      runAt: 'document_start', world: 'MAIN', persistAcrossSessions: true
    };
    if (scripts.length) await chrome.scripting.updateContentScripts([config]);
    else await chrome.scripting.registerContentScripts([config]);
  } else if (scripts.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [registration] });
  }
  if (previous && previous !== next) {
    const tabs = await chrome.tabs.query({ url: profileMatches(previous) }).catch(() => []);
    await Promise.allSettled(tabs.map(tab => chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: 'MAIN',
      func: () => { window[Symbol.for('dogebot.tiktok.lists.v1')]?.stop(); }
    })));
    if (!next) await chrome.permissions.remove(tiktokPermission).catch(() => {});
  }
}

// The site controls MAIN. Treat a snapshot as untrusted even when injected by us.
// A page can never request a send. Only the extension can initiate an inspection.
export async function readSnapshot(tabId, documentId, kind) {
  if (!documentId || !['favorites', 'likes'].includes(kind)) return null;
  try {
    if (!await chrome.permissions.contains(tiktokPermission)) return null;
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] }, world: 'MAIN', args: [kind],
      func: key => {
        const candidate = window[Symbol.for('dogebot.tiktok.lists.v1')]?.read(key);
        if (!Array.isArray(candidate?.rows)) return null;
        return {
          owner: String(candidate.owner).slice(0, 33), kind: String(candidate.kind).slice(0, 12),
          at: Number(candidate.at), transport: String(candidate.transport).slice(0, 6),
          rows: candidate.rows.slice(0, 150).map(row => ({
            author: typeof row.author === 'string' ? row.author.slice(0, 33) : '',
            id: typeof row.id === 'string' ? row.id.slice(0, 25) : '',
            title: typeof row.title === 'string' ? row.title.slice(0, 160) : ''
          }))
        };
      }
    });
    return frame?.result;
  } catch {
    return null;
  }
}

export function selectList(data, visible, snapshot, owner, now = Date.now()) {
  const fallback = { kind: data.kind, items: visible, automatic: data.automatic, source: 'DOM' };
  if (!snapshot || snapshot.owner !== owner || snapshot.kind !== data.kind ||
      !['Fetch', 'XHR'].includes(snapshot.transport) || !Number.isSafeInteger(snapshot.at) ||
      snapshot.at > now || now - snapshot.at >= 120000 ||
      !Array.isArray(snapshot.rows) || snapshot.rows.length > 150) return fallback;

  const items = [];
  const seen = new Set();
  for (const row of snapshot.rows) {
    if (typeof row?.id !== 'string' || !/^\d{10,24}$/.test(row.id) ||
        typeof row.author !== 'string' || !/^[a-zA-Z0-9_.]{1,32}$/.test(row.author)) return fallback;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const title = typeof row.title === 'string' ? row.title.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    items.push({ id: row.id, url: 'https://www.tiktok.com/@' + row.author + '/video/' + row.id, title });
  }
  if (!items.length) return fallback;
  // Never replace a more complete DOM list with a shorter or stale first page.
  if (visible.some((item, index) => item.url !== items[index]?.url)) return fallback;
  return {
    kind: data.kind, items, source: snapshot.transport,
    automatic: Boolean(data.automatic && visible.length), verifiedCount: visible.length
  };
}
