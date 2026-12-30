// Registered at document_start in MAIN. No extension APIs or credentials here.
// Observe only the first page requested by the website. Never issue a request.
(() => {
  const slot = Symbol.for('dogebot.tiktok.lists.v1');
  const profile = () => location.pathname.match(/^\/@([a-zA-Z0-9_.]{1,32})\/?$/)?.[1].toLowerCase();
  const owner = profile();
  if (location.origin !== 'https://www.tiktok.com' || !owner || window[slot]) return;
  const maxBytes = 4 * 1024 * 1024;
  const latest = new Map();
  const live = () => window[slot] === bridge && profile() === owner;

  function classify(raw) {
    const url = new URL(raw, location.href);
    if (url.origin !== location.origin) return;
    for (const field of ['cursor', 'maxCursor', 'max_cursor', 'offset', 'collectionId', 'collection_id', 'collects_id']) {
      if (url.searchParams.getAll(field).some(value => value !== '0' && value !== '')) return;
    }
    // TikTok uses "favorite" for likes. A named collection is a different list.
    const path = url.pathname.replace(/\/$/, '');
    if (path === '/api/favorite/item_list' || path === '/api/user/favorite/item_list') return 'likes';
    if (path === '/api/user/collect/item_list' || path === '/api/collect/item_list') return 'favorites';
  }

  function begin(method, address) {
    if (!live() || method.toUpperCase() !== 'GET') return;
    const kind = classify(address);
    if (!kind) return;
    // Starting a newer request invalidates both the previous cache and late replies.
    const ticket = { kind };
    latest.set(kind, ticket);
    return ticket;
  }

  function record(ticket, body, transport) {
    if (!live() || latest.get(ticket.kind) !== ticket) return;
    if (!Array.isArray(body?.itemList) || ![0, '0', undefined].includes(body.statusCode) ||
        ![0, '0', undefined].includes(body.status_code)) return;
    const rows = [];
    for (const item of body.itemList.slice(0, 150)) {
      if (!item || item.imagePost || item.imagePostInfo) continue;
      const author = item.author?.uniqueId;
      if (typeof item.id !== 'string' || !/^\d{10,24}$/.test(item.id) ||
          typeof author !== 'string' || !/^[a-zA-Z0-9_.]{1,32}$/.test(author)) continue;
      rows.push({ id: item.id, author, title: typeof item.desc === 'string' ? item.desc.slice(0, 160) : '' });
    }
    if (!rows.length) return;
    ticket.snapshot = { owner, kind: ticket.kind, at: Date.now(), transport, rows };
    setTimeout(() => { if (latest.get(ticket.kind) === ticket) latest.delete(ticket.kind); }, 120000);
  }

  async function observe(ticket, response) {
    if (!live() || !response.ok || response.redirected || classify(response.url) !== ticket.kind ||
        Number(response.headers.get('Content-Length')) > maxBytes) return;
    const reader = response.clone().body?.getReader();
    if (!reader) return;
    let size = 0;
    let json = '';
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes || !live() || latest.get(ticket.kind) !== ticket) {
        reader.cancel().catch(() => {});
        return;
      }
      json += decoder.decode(value, { stream: true });
    }
    record(ticket, JSON.parse(json + decoder.decode()), 'Fetch');
  }

  const originalFetch = window.fetch;
  function watchFetch(input, init) {
    const promise = Reflect.apply(originalFetch, this, arguments);
    try {
      const ticket = begin(init?.method || input?.method || 'GET', input?.url ?? input);
      if (ticket) promise.then(response => observe(ticket, response)).catch(() => {});
    } catch { /* observation must not change page behavior */ }
    return promise;
  }

  const xhr = XMLHttpRequest.prototype;
  const originalOpen = xhr.open;
  const listeners = new WeakMap();
  function watchOpen(method, url) {
    const result = Reflect.apply(originalOpen, this, arguments);
    try {
      const previous = listeners.get(this);
      if (previous) this.removeEventListener('load', previous);
      const ticket = begin(method, url);
      if (ticket) {
        const read = () => {
          try {
            if (!live() || this.status !== 200 || classify(this.responseURL) !== ticket.kind ||
                Number(this.getResponseHeader('Content-Length')) > maxBytes) return;
            if (this.responseType === 'json') record(ticket, this.response, 'XHR');
            else if ((!this.responseType || this.responseType === 'text') && this.responseText.length <= maxBytes) {
              record(ticket, JSON.parse(this.responseText), 'XHR');
            }
          } catch { /* non-JSON response */ }
        };
        listeners.set(this, read);
        this.addEventListener('load', read, { once: true });
      }
    } catch { /* leave the original XHR untouched */ }
    return result;
  }

  const bridge = Object.freeze({
    read(kind) {
      const snapshot = latest.get(kind)?.snapshot;
      if (live() && snapshot && Date.now() - snapshot.at < 120000) return snapshot;
    },
    stop() {
      latest.clear();
      if (window.fetch === watchFetch) window.fetch = originalFetch;
      if (xhr.open === watchOpen) xhr.open = originalOpen;
      if (window[slot] === bridge) delete window[slot];
    }
  });
  Object.defineProperty(window, slot, { value: bridge, configurable: true });
  window.fetch = watchFetch;
  xhr.open = watchOpen;
})();
