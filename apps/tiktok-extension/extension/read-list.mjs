// Executed in the isolated world of the user-selected profile. Keep self-contained.
// A restore is only requested for a background tab that this extension just reloaded.
export async function readList(expectedOwner, manualKind, restoreKind = null, includeCover = false, includePhotos = false, historyLimit = 0) {
  const groups = {
    favorites: '[data-e2e="favorites-item-list"],[data-e2e="user-favorite-item-list"],[data-e2e="user-favorites-item-list"],' +
      '[data-e2e="user-collect-item-list"],[data-e2e="user-collection-item-list"]',
    likes: '[data-e2e="user-liked-item-list"],[data-e2e="user-like-item-list"]'
  };
  const tabSelector = '[role="tab"], [data-e2e$="-tab"]';
  const visible = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"], [hidden], [inert]');
  const find = selector => [...document.querySelectorAll(selector)].filter(visible);
  const detect = el => {
    const key = el.dataset.e2e || '';
    if (/^(user-)?(favou?rites?|collect|collections?)-tab$/.test(key)) return 'favorites';
    if (/^(user-)?(liked?|likes)-tab$/.test(key)) return 'likes';
    if (/^(user-)?(posts?|videos?|reposts?)-tab$/.test(key)) return 'posts';
    for (const raw of [el.getAttribute('aria-label'), el.textContent]) {
      const label = raw?.trim().toLowerCase().replace(/\s*[\d,.]+[km万]?\s*$/i, '');
      if (/^(favou?rites?|collections?|收藏|我的收藏)$/.test(label)) return 'favorites';
      if (/^(liked( videos)?|likes|点赞|按讚|赞过|喜欢|喜歡|我的喜欢|已赞)$/.test(label)) return 'likes';
      if (/^(posts?|videos?|reposts?|作品|视频|影片|轉發|转发)$/.test(label)) return 'posts';
    }
  };
  const selected = el => el.matches('[aria-selected="true"],[data-state="active"],[aria-current="page"],[aria-pressed="true"]');
  function blocked() {
    if (location.origin !== 'https://www.tiktok.com' ||
        location.pathname.toLowerCase().replace(/\/$/, '') !== '/@' + expectedOwner) {
      return '页面账号已变化，请回到设置中的个人主页。';
    }
    if (find('[data-e2e="login-modal"],#captcha_container,iframe[src*="captcha"]').length) {
      return '请在 TikTok 网页完成登录或验证，再重新开启。';
    }
    if (window.scrollY > 100 || find('[role="dialog"][aria-modal="true"]').length) {
      return '请关闭弹层并回到列表顶部。';
    }
  }
  function inspect(tabs) {
    const active = new Set(tabs.filter(selected).map(detect).filter(Boolean));
    const dedicated = Object.keys(groups).filter(kind => find(groups[kind]).length);
    if (active.has('posts') || active.size > 1 || dedicated.length > 1 ||
        (active.size && dedicated.length && !active.has(dedicated[0]))) {
      return { error: '当前页面未明确显示收藏或点赞，请检查所选列表。' };
    }
    const detected = dedicated[0] || [...active][0];
    const kind = detected || manualKind;
    if (!Object.hasOwn(groups, kind)) return { choose: true };
    if (manualKind && detected && manualKind !== detected) return { error: '所选类型和页面不同，请重新检查。' };
    const grids = dedicated.length ? find(groups[kind]) : find('[role="tabpanel"], [data-e2e="user-post-item-list"]');
    // Nested panels can describe a single grid. Never combine distinct visible grids.
    const roots = grids.filter(node => !grids.some(other => node !== other && node.contains(other)));
    if (roots.length > 1) return { error: '同时发现多个视频列表，无法确认来源。' };
    const panel = roots[0];
    const root = panel || (manualKind && find('main, [role="main"]')[0]);
    if (!root) return { choose: true, kind };
    if (root.scrollTop > 100) return { error: '请先回到列表顶部。' };
    if (root.closest('[aria-busy="true"]')) return { error: '列表还在加载，请稍后再试。' };
    const selector = includePhotos ? 'a[href*="/video/"], a[href*="/photo/"]' : 'a[href*="/video/"]';
    const candidates = [...root.querySelectorAll(selector)]
      .filter(a => visible(a) && !a.closest('aside,nav,footer,[role="dialog"]'));
    const links = candidates.slice(0, 150);
    // Older rows are only for local deduplication. Never collect their image or caption.
    const olderHrefs = historyLimit > links.length
      ? candidates.slice(links.length, historyLimit).map(a => a.href.split(/[?#]/, 1)[0]).filter(href => href.length <= 128)
      : [];
    const thumbnails = links.map(a => {
      const img = a.querySelector('img');
      return {
        alt: img?.alt?.slice(0, 512),
        src: includeCover ? (img?.currentSrc || img?.src || '').slice(0, 4096) : undefined
      };
    });
    return { kind, hrefs: links.map(a => a.href), thumbnails, olderHrefs, automatic: Boolean(detected && panel) };
  }

  if (!restoreKind) {
    const error = blocked();
    return error ? { error } : inspect(find(tabSelector));
  }

  // A reload often selects Posts. Only click a unique, explicitly named tab.
  // Wait for the old grid to change and the new list to stabilize after hydration.
  if (!Object.hasOwn(groups, restoreKind)) return { error: '无法识别目标列表。' };
  // A browser can report a visible document in an inactive tab. Ask the worker
  // about this exact tab before changing the page or accepting a visible grid.
  async function stillBackground() {
    try {
      return await chrome.runtime.sendMessage({ action: 'checkRefresh', kind: restoreKind }) === true;
    } catch { return false; }
  }
  const foreground = { error: '标签页已切到前台或检查已停止，请手动确认当前列表。' };
  if (document.visibilityState !== 'hidden' && !await stillBackground()) return foreground;
  let clicked = false;
  let before = '';
  let last = '';
  let stableSince = 0;
  const deadline = Date.now() + 12000;
  do {
    const error = blocked();
    if (error) return { error };
    const tabs = find(tabSelector);
    const result = inspect(tabs);
    const current = result.hrefs?.map(href => new URL(href).pathname).join('\n');
    if (result.kind === restoreKind && result.automatic && current && current !== before) {
      if (current === last && Date.now() - stableSince >= 750) return await stillBackground() ? result : foreground;
      if (current !== last) stableSince = Date.now();
      last = current;
    } else {
      last = '';
      if (!clicked && !tabs.some(tab => selected(tab) && detect(tab) === restoreKind) &&
          !find(groups[restoreKind]).length) {
        const choices = tabs.filter(tab => detect(tab) === restoreKind &&
          !tab.closest('a,form,aside,footer,[role="dialog"],[disabled],[aria-disabled="true"]'));
        // An inner data-e2e label and its outer role=tab can refer to one control.
        const targets = choices.filter(node => !choices.some(other => other !== node && other.contains(node)));
        if (targets.length > 1) return { error: '存在多个同名标签，已停止自动刷新。' };
        if (targets.length === 1) {
          if (!await stillBackground()) return foreground;
          before = find('[role="tabpanel"] a[href*="/video/"], [data-e2e$="item-list"] a[href*="/video/"]')
            .slice(0, 150).map(a => a.pathname).join('\n');
          clicked = true;
          targets[0].click();
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  return { error: '刷新后未能确认目标列表，请手动选择收藏或点赞。' };
}
