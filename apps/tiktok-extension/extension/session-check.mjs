// Serialized by chrome.scripting into the profile's isolated world. Only setup
// observes resource timings. Polling uses neither those entries nor page markup.
export async function checkSessionList(owner, kind, operation = 'verify', request = null) {
  const paths = {
    likes: ['/api/favorite/item_list', '/api/user/favorite/item_list'],
    favorites: ['/api/user/collect/item_list', '/api/collect/item_list']
  };
  const samePage = () => location.origin === 'https://www.tiktok.com' &&
    location.pathname.toLowerCase().replace(/\/$/, '') === '/@' + owner;
  if (!samePage() || (kind !== null && !Object.hasOwn(paths, kind))) return { error: '当前主页与任务不匹配。' };
  function parse(entry) {
    if (!['fetch', 'xmlhttprequest'].includes(entry.initiatorType)) return;
    if (!URL.canParse(entry.name)) return;
    const url = new URL(entry.name);
    if (url.origin !== location.origin || url.username || url.password) return;
    const list = Object.keys(paths).find(k => paths[k].includes(url.pathname.replace(/\/$/, '')));
    if (!list) return;
    const params = url.searchParams;
    if (['cursor', 'maxCursor', 'max_cursor', 'offset', 'collectionId', 'collection_id', 'collects_id']
      .some(key => params.getAll(key).some(value => value && value !== '0'))) return;
    // Construct a new request from a short allowlist. Never reuse a signed request.
    const target = new URL(url.pathname, location.origin);
    for (const key of ['aid', 'app_name', 'device_platform', 'secUid', 'count', 'cursor']) {
      const value = params.get(key);
      if (value && /^[a-zA-Z0-9_-]{1,160}$/.test(value)) target.searchParams.set(key, value);
    }
    return { kind: list, address: target.href };
  }
  let address;
  if (operation === 'poll') {
    // Rebuild and compare the entire address, including the allowlisted query.
    // An arbitrary URL, another list or an extra parameter must never be fetched.
    const parsed = parse({ initiatorType: 'fetch', name: request });
    if (!parsed || parsed.kind !== kind || parsed.address !== request) return { error: '接口配置无效，请重新绑定。' };
    address = parsed.address;
  } else if (kind) {
    const candidates = new Set(performance.getEntriesByType('resource').map(parse)
      .filter(item => item?.kind === kind).map(item => item.address));
    if (candidates.size !== 1) return { error: candidates.size ? '检测到多个列表来源，已跳过。' :
      '此页未保留列表请求。请另开个人主页，先点只读验证，再打开列表。' };
    address = [...candidates][0];
  } else {
    // On a separate tab the resource buffer can fill before the user opens a
    // list. Observe exactly the next list load, then wait for a second click.
    const pair = ['prepare', 'restore', 'collect'].includes(operation);
    const slot = Symbol.for(pair ? 'dogebot.session-pair.v1' : 'dogebot.session-check.v1');
    let capture = globalThis[slot];
    const now = Date.now();
    // The page's isolated world can disappear while the extension still has
    // a valid draft. Only recover timings from this preparation window.
    const restoring = pair && operation !== 'prepare' && Number.isSafeInteger(request);
    if (restoring && (request <= now || request > now + 120000)) return { expired: true };
    if (operation === 'prepare' || !capture || capture.owner !== owner || capture.expires <= now ||
        (restoring && capture.expires !== request)) {
      capture?.stop();
      const collect = entries => {
        if (!samePage() || capture.expires <= Date.now()) return capture.stop();
        for (const entry of entries) {
          const next = parse(entry);
          if (!next) continue;
          if (pair) {
            const prev = capture.requests[next.kind];
            if (prev && prev !== next.address) capture.ambiguous = true;
            capture.requests[next.kind] = next.address;
            continue;
          }
          capture.next = next;
          observer.disconnect();
          break;
        }
        if (pair && capture.requests.likes && capture.requests.favorites) observer.disconnect();
      };
      const observer = new PerformanceObserver(batch => collect(batch.getEntries()));
      capture = { owner, requests: {}, expires: restoring ? request : now + 120000, stop() {
        observer.disconnect();
        if (globalThis[slot] === capture) delete globalThis[slot];
      } };
      globalThis[slot] = capture;
      observer.observe({ type: 'resource' });
      setTimeout(capture.stop, capture.expires - now);
      if (restoring) {
        collect(performance.getEntriesByType('resource').filter(entry =>
          performance.timeOrigin + entry.startTime >= request - 120000));
      }
    }
    if (operation === 'collect') {
      const { favorites, likes } = capture.requests;
      const a = favorites && new URL(favorites).searchParams.get('secUid');
      const b = likes && new URL(likes).searchParams.get('secUid');
      if (capture.ambiguous || (a && b && a !== b)) {
        capture.stop();
        return { error: '列表来源不一致，请回到本人主页重新准备。', conflict: true };
      }
      if (!favorites || !likes) {
        const missing = [!favorites && '收藏', !likes && '已赞'].filter(Boolean);
        return { error: '正在等待' + missing.join('和') + '。请在本页打开相应列表，加载后再点开启。' };
      }
      // Keep the sanitized pair until expiry so a failed first request can
      // be retried without requiring another pair of page loads.
      return { requests: { favorites, likes } };
    }
    if (pair) return { expires: capture.expires };
    if (!capture.next) return { prompt: '请在两分钟内打开收藏或已赞，列表加载后再点一次只读验证。' };
    ({ kind, address } = capture.next);
    capture.stop();
  }
  try {
    const response = await fetch(address, {
      mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'origin', signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return { error: '接口返回 HTTP ' + response.status + '。', transient: response.status >= 500 };
    if (!response.body || !response.headers.get('content-type')?.toLowerCase().includes('json')) {
      return { error: '接口未返回 JSON 列表。' };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let json = '';
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4 * 1024 * 1024) {
        await reader.cancel();
        return { error: '接口响应过大。' };
      }
      json += decoder.decode(value, { stream: true });
    }
    if (!bytes) return { error: '接口返回空响应。' };
    const body = JSON.parse(json + decoder.decode());
    if (!samePage() || ![0, '0', undefined].includes(body?.statusCode) ||
        ![0, '0', undefined].includes(body?.status_code) || !Array.isArray(body?.itemList)) {
      return { error: '接口未返回有效的作品列表。' };
    }
    if (body.itemList.length > 150) return { error: '接口列表过长，请重新核对。' };
    const ids = body.itemList.map(item => item?.id);
    if (!ids.length || !ids.every(id => typeof id === 'string' && /^\d{10,24}$/.test(id))) {
      return { error: '接口没有可核对的作品 ID。' };
    }
    if (operation !== 'poll') return { kind, ids: [...new Set(ids)] };
    const rows = [];
    for (const item of body.itemList) {
      const author = item.author?.uniqueId;
      if (typeof author !== 'string' || !/^[a-zA-Z0-9_.]{1,32}$/.test(author)) return { error: '作品作者信息不完整。' };
      const photo = item.imagePost || item.imagePostInfo;
      const cover = photo?.cover?.imageURL?.urlList?.[0] || photo?.images?.[0]?.imageURL?.urlList?.[0] ||
        item.video?.cover || item.video?.originCover;
      rows.push({ id: item.id, author, photo: Boolean(photo),
        title: typeof item.desc === 'string' ? item.desc.slice(0, 512) : '',
        cover: typeof cover === 'string' && cover.length <= 4096 ? cover : '' });
    }
    return { kind, rows };
  } catch {
    return { error: '请求失败或返回内容无法解析。', transient: true };
  }
}
