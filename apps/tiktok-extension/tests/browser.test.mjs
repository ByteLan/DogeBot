// Local UI harness. All pages and API responses are synthetic. No installed extension is needed.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

test('弹窗授权、接口预览、刷新后恢复列表、网页回退、重试和清理', async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM || undefined });
  try {
    const context = await browser.newContext({ viewport: { width: 372, height: 580 } });
    const profile = await context.newPage();
    const popup = await context.newPage();
    const errors = [];
    popup.on('pageerror', e => errors.push(e.message));
    popup.setDefaultTimeout(4000);
    const list = text => '<main>' + text + '</main>';
    const videoPath = i => '/@user' + i + '/video/734567890123456789' + i + '?tracking=drop';
    const link = i => '<a href="' + videoPath(i) + '">Video ' + i + '</a>';
    const favorites = html => list('<section data-e2e="user-favorite-item-list">' + html + '</section>');
    const root = path.resolve(import.meta.dirname, '..', 'extension');
    let responseIds = [2, 1];
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.href === 'https://www.tiktok.com/@demo') {
        return route.fulfill({ body: favorites(link(2) + link(1)), contentType: 'text/html' });
      }
      if (url.origin === 'https://www.tiktok.com' &&
          ['/api/user/collect/item_list/', '/api/favorite/item_list/', '/api/user/favorite/item_list/'].includes(url.pathname)) {
        return route.fulfill({json: { statusCode: 0, itemList: responseIds.map(i => ({
          author: { uniqueId: 'user' + i }, id: '734567890123456789' + i, desc: '示例视频 ' + i
        })) }});
      }
      if (url.origin === 'https://preview.invalid') {
        const name = url.pathname.slice(1);
        if (/^icons\/(16|32|48|128)\.png$/.test(name)) return route.fulfill({path:path.join(root, name)});
        if (name === 'popup.html') {
          const template = fs.readFileSync(path.join(root, name), 'utf8');
          return route.fulfill({ contentType: 'text/html', body: template.replace('<script type="module" src="popup.js"></script>',
            '<script type="module">await import("./worker.js"); await import("./popup.js");</script>') });
        }
        if (['popup.css', 'popup.js', 'worker.js', 'core.mjs', 'cards.mjs', 'covers.mjs', 'read-list.mjs',
          'network.mjs', 'api-watch.mjs', 'session-check.mjs'].includes(name)) {
          return route.fulfill({ path: path.join(root, name), contentType: name === 'popup.css' ? 'text/css' : 'text/javascript' });
        }
      }
      await route.abort();
    });
    await profile.goto('https://www.tiktok.com/@demo');
    const { readList } = await import('../extension/read-list.mjs');
    // Use the actual injected function with its arguments in a separate page.
    const scan = args => profile.evaluate('(' + readList.toString() + ')(...' + JSON.stringify(args) + ')');
    assert.equal((await scan(['demo', null])).kind, 'favorites');
    assert.ok((await scan(['someone_else', null])).error);
    // The current profile has no <main> and the video grid is not a tabpanel.
    const savedGrid = '<div data-e2e="favorites-item-list">' + link(2) + link(1) + '</div>';
    await profile.setContent('<div data-e2e="user-page">' +
      '<div role="tab" aria-selected="true" data-e2e="favorites-tab">收藏</div>' +
      savedGrid + link(4) + '</div>');
    const saved = await scan(['demo', null]);
    assert.equal(saved.automatic, true);
    assert.equal(saved.kind, 'favorites');
    assert.deepEqual(saved.hrefs, [2, 1].map(i => 'https://www.tiktok.com' + videoPath(i)));
    assert.ok((await scan(['demo', 'likes'])).error);
    await profile.setContent('<div role="tab" aria-selected="true">已赞</div>' + savedGrid);
    assert.ok((await scan(['demo', null])).error);
    await profile.setContent(list('<div data-e2e="user-liked-item-list">' + link(3) +
      '<div hidden>' + link(2) + '</div></div><aside>' + link(4) + '</aside>'));
    const liked = await scan(['demo', null]);
    assert.equal(liked.kind, 'likes');
    assert.equal(liked.hrefs.length, 1);
    const longList = Array.from({ length: 234 }, (_, i) => link(i)).join('');
    await profile.setContent(list('<div data-e2e="user-liked-item-list">' + longList + '</div>'));
    assert.deepEqual((await scan(['demo', null])).olderHrefs, []);
    const history = await scan(['demo', null, null, false, true, 10000]);
    assert.equal(history.hrefs.length, 150);
    assert.equal(history.thumbnails.length, 150);
    assert.equal(history.olderHrefs.length, 84);
    assert.equal(history.olderHrefs[0], 'https://www.tiktok.com' + videoPath(150).split('?')[0]);
    await profile.setContent(list('<button role="tab" aria-selected="true">Videos</button>' + link(3)));
    assert.ok((await scan(['demo', 'likes'])).error);
    await profile.setContent(list(link(1)));
    assert.ok((await scan(['demo', null])).choose);
    assert.equal((await scan(['demo', 'favorites'])).automatic, false);
    await profile.setContent(list('<button role="tab" aria-selected="true">Liked</button><div role="tabpanel">' + link(4) + '</div>'));
    assert.equal((await scan(['demo', null])).kind, 'likes');
    assert.match((await scan(['demo', null, 'likes'])).error, /前台/);
    await profile.setContent(list('<div data-e2e="login-modal">请登录</div>' + favorites(link(1))));
    assert.match((await scan(['demo', null])).error, /登录/);
    await profile.setContent(list('<div data-e2e="user-favorite-item-list">' + link(2) + '</div><div data-e2e="user-liked-item-list">' + link(3) + '</div>'));
    assert.ok((await scan(['demo', null])).error);
    await profile.setContent(list('<div role="tab" data-state="active">我的喜欢</div><div data-e2e="user-post-item-list">' + link(1) + '</div>'));
    assert.equal((await scan(['demo', null])).kind, 'likes');
    await profile.setContent(favorites(link(2) + link(1)));
    await popup.exposeFunction('readFixture', (fn, args) => profile.evaluate('(' + fn + ')(...' + JSON.stringify(args) + ')'));
    await popup.addInitScript(() => {
      function area() {
        let state = {};
        return {
          async setAccessLevel() {},
          async set(data) { Object.assign(state, structuredClone(data)); },
          async get(keys) { return structuredClone(Object.fromEntries([keys].flat().map(key => [key, state[key]]))); },
          async clear() { state = {}; }
        };
      }
      let listener;
      window.mockMessages = [];
      window.fetch = async (url, opts) => {
        if (url !== 'https://open.larksuite.com/open-apis/bot/v2/hook/LOCAL-TEST-ONLY') throw Error('Unexpected destination');
        window.mockMessages.push(JSON.parse(opts.body));
        return Response.json({ code: window.testCode || 0 });
      };
      window.chrome ||= {};
      Object.assign(window.chrome, {
        runtime: {
          getURL: name => location.origin + '/' + name,
          onMessage: { addListener(fn) { listener = fn; } },
          sendMessage: msg => new Promise(resolve => listener(msg, { url: location.href }, resolve))
        },
        storage: { local: area(), session: area() },
        permissions: {async request() {return true;}, async contains() {return true;}, async remove() {return true;}},
        tabs: {
          async query() { return [{id: 3, url: 'https://www.tiktok.com/@demo'}]; },
          async get() { return {url: 'https://www.tiktok.com/@demo', active: !window.mockBackground, status: 'complete'}; },
          async reload(id) { window.mockReload = id; },
          onUpdated: { addListener(fn) { window.onUpdate = fn; } },
          onRemoved: { addListener() {} }
        },
        scripting: {
          async getRegisteredContentScripts() { return window.scripts || []; },
          async registerContentScripts(scripts) { window.scripts = scripts; },
          async unregisterContentScripts() { window.scripts = []; },
          async executeScript({func, args}) {
            return [{ documentId: 'mock-doc', result: await window.readFixture(func.toString(), args || []) }];
          }
        },
        alarms: { async get() {}, async create() {}, async clear() {}, onAlarm: {addListener(fn) { window.alarm = fn; }} },
        action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} }
      });
    });
    popup.on('dialog', dialog => dialog.accept());
    const shot = async name => {
      if (!process.env.SHOTS) return;
      await popup.screenshot({ path: path.join(process.env.SHOTS, name + '.png'), fullPage: true });
    };
    const click = id => popup.locator('#' + id).click();
    const wait = text => popup.getByText(text, {exact:false}).first().waitFor();
    await popup.goto('https://preview.invalid/popup.html');
    await wait('设置同步');
    await shot('settings');
    await popup.fill('#owner', '@demo');
    await popup.check('#network');
    await popup.fill('#url', 'https://open.larksuite.com/open-apis/bot/v2/hook/LOCAL-TEST-ONLY');
    await popup.click('button[type=submit]');
    await click('test');
    const [registration] = await popup.evaluate(() => window.scripts);
    assert.equal(registration.world, 'MAIN');
    assert.equal(registration.runAt, 'document_start');
    assert.ok(registration.matches.every(p => p.startsWith('https://www.tiktok.com/@demo')));
    await profile.addInitScript({path: path.join(root, registration.js[0])});
    await profile.reload();
    const capture = async () => {
      const data = await profile.evaluate(async () => (await fetch('/api/user/collect/item_list/?cursor=0')).json());
      assert.equal(data.itemList.length, responseIds.length);
      await profile.waitForFunction(expected => window[Symbol.for('dogebot.tiktok.lists.v1')].read('favorites')?.rows.length === expected, responseIds.length);
    };
    await capture();
    const xhr = (cursor, type) => profile.evaluate(([cursor, type]) => new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      const path = type === 'json' ? '/api/favorite/item_list/' : '/api/user/favorite/item_list/';
      request.open('GET', path + '?cursor=' + cursor);
      request.responseType = type;
      request.onload = () => {
        const data = type === 'json' ? request.response : JSON.parse(request.responseText);
        resolve(data.itemList[0].id);
      };
      request.onerror = reject;
      request.send();
    }), [cursor, type]);
    const snapshot = kind => profile.evaluate(key => window[Symbol.for('dogebot.tiktok.lists.v1')].read(key), kind);
    for (const type of ['json', 'text']) {
      responseIds = type === 'json' ? [4] : [6];
      const id = await xhr(0, type);
      const liked = await snapshot('likes');
      assert.equal(liked.transport, 'XHR');
      assert.equal(liked.rows[0].id, id);
      responseIds = [8];
      assert.notEqual(await xhr(20, type), id);
      assert.deepEqual(await snapshot('likes'), liked);
      assert.equal((await snapshot('favorites')).transport, 'Fetch');
    }
    responseIds = [2, 1];
    await wait('机器人已接收测试消息');
    const testMsg = await popup.evaluate(() => window.mockMessages.pop());
    assert.match(testMsg.content.text, /推送测试/);
    assert.ok(!testMsg.content.text.includes('@demo') && !testMsg.content.text.includes('https://'));
    await click('scan');
    await wait('首次记录 2 条');
    await wait('接口响应 · Fetch');
    await wait('示例视频 2');
    await shot('network');
    await click('baseline');
    await popup.selectOption('#refresh', '5');
    await shot('options');
    await click('watch');
    await wait('自动推送已开启');
    assert.equal(await popup.evaluate(() => window.mockMessages.length), 0);
    await shot('watching');
    // Advance the saved timer. A foreground tab can be scanned but never reloaded.
    await popup.evaluate(async () => {
      const {watch} = await chrome.storage.session.get('watch');
      watch.favorites.lastRefresh -= 301000;
      await chrome.storage.session.set({watch});
      await window.alarm({name:'check-visible-lists'});
    });
    assert.equal(await popup.evaluate(() => window.mockReload), undefined);
    await popup.evaluate(async () => {
      window.mockBackground = true;
      await window.alarm({name:'check-visible-lists'});
    });
    assert.equal(await popup.evaluate(() => window.mockReload), 3);
    // Simulate a reloaded profile landing on Posts. The new grid appears asynchronously.
    await profile.setContent(list('<button role="tab" aria-selected="true">Videos</button>' +
      '<button role="tab" data-e2e="favorites-tab" aria-selected="false">Favorites</button>' +
      '<div role="tabpanel">' + link(9) + link(1) + '</div>'));
    await profile.evaluate(html => {
      // The document is visible even though Chrome reports that its tab is inactive.
      window.chrome ||= {};
      window.chrome.runtime = {
        sendMessage: async msg => msg.action === 'checkRefresh' && msg.kind === 'favorites'
      };
      const tabs = document.querySelectorAll('[role="tab"]');
      window.clicked = 0;
      tabs[1].addEventListener('click', () => {
        window.clicked++;
        tabs[0].setAttribute('aria-selected', 'false');
        tabs[1].setAttribute('aria-selected', 'true');
        setTimeout(() => { document.querySelector('[role="tabpanel"]').innerHTML = html; }, 850);
      });
    }, link(3) + link(2) + link(1));
    await popup.evaluate(() => window.onUpdate(3, {status:'complete'}));
    await popup.waitForFunction(() => window.mockMessages.length === 1);
    assert.equal(await profile.evaluate(() => window.clicked), 1);
    const firstMessage = await popup.evaluate(() => window.mockMessages[0].content.text);
    assert.ok(firstMessage.includes('@user3') && !firstMessage.includes('@user9'));
    await popup.evaluate(() => window.onUpdate(3, {status:'complete'}));
    assert.equal(await popup.evaluate(() => window.mockMessages.length), 1);
    await click('stop');
    await profile.setContent(favorites(link(5) + link(4) + link(3) + link(2)));
    await click('scan');
    await wait('发现 2 条新增');
    await wait('网页链接 · 没有匹配的新响应');
    await click('back');
    responseIds = [5, 4, 3, 2];
    await capture();
    await click('scan');
    await wait('接口响应 · Fetch');
    assert.equal(await popup.locator('ol a').count(), 2);
    assert.ok(await popup.evaluate(() => document.body.scrollWidth <= 372));
    await shot('review');
    await popup.evaluate(() => window.testCode = 19021);
    await click('send');
    await wait('2 条待确认');
    assert.ok(!JSON.stringify(await popup.evaluate(() => chrome.storage.local.get('library'))).includes('示例视频'));
    await shot('pending');
    await popup.evaluate(() => window.testCode = 0);
    await click('retry');
    await wait('群机器人已确认接收');
    assert.equal(await popup.locator('#sent').innerText(), '3');
    const messages = await popup.evaluate(() => window.mockMessages);
    assert.equal(messages.length, 3);
    assert.equal(messages[1].content.text, messages[2].content.text);
    assert.ok(!messages[1].content.text.includes('tracking'));
    assert.deepEqual(errors, []);
    await click('scan');
    await wait('暂无新增');
    await click('toggle');
    await click('clear');
    await wait('本地数据已清除');
    assert.deepEqual(await popup.evaluate(() => window.scripts), []);
    assert.equal(await profile.evaluate(() => Boolean(window[Symbol.for('dogebot.tiktok.lists.v1')])), false);

    // Exercise the real DOM -> JPEG -> signed card path with a local image and a fake native host.
    const cdn = 'https://p16-common-sign.tiktokcdn.com/demo.avif?temporary=do-not-store';
    const hook = 'https://open.larkoffice.com/open-apis/bot/v2/hook/LOCAL-TEST-ONLY';
    await popup.evaluate(({ cdn, hook }) => {
      window.uploads = [];
      window.mockMessages = [];
      window.fetch = async (url, opts) => {
        if (url === cdn) {
          const image = new OffscreenCanvas(8, 8);
          image.getContext('2d').fillRect(0, 0, 8, 8);
          return new Response(await image.convertToBlob());
        }
        if (url !== hook) throw Error('Unexpected destination');
        window.mockMessages.push(JSON.parse(opts.body));
        return Response.json({ code: window.testCode });
      };
      chrome.runtime.sendNativeMessage = async (host, msg) => {
        if (host !== 'com.dogebot.tiktok_cover') throw Error('Unexpected host');
        if (msg.type === 'ping') return { ready: true };
        window.uploads.push({ keys: Object.keys(msg).sort(), jpeg: msg.image.startsWith('/9j/') });
        return { imageKey: 'img_mock_cover' };
      };
    }, { cdn, hook });
    await popup.fill('#owner', 'demo');
    await popup.fill('#url', hook);
    await popup.fill('#secret', 'mock-signing-secret');
    await popup.selectOption('#format', 'cover');
    await popup.click('button[type=submit]');
    await wait('已保存');
    const thumbnail = i => '<a href="' + videoPath(i) + '"><img src="' + cdn +
      '" alt="猫友 使用 某人 的 原声 创作的 午后小猫 #猫">Video</a>';
    await profile.setContent(favorites(thumbnail(1)));
    await click('scan');
    await wait('首次记录 1 条');
    await click('baseline');
    await click('watch');
    await wait('自动推送已开启');
    assert.deepEqual(await popup.evaluate(() => window.uploads), []);
    await profile.setContent(favorites(thumbnail(2) + thumbnail(1)));
    await popup.evaluate(async () => {
      window.testCode = 19021;
      await window.alarm({name:'check-visible-lists'});
    });
    const pending = await popup.evaluate(async () => (await chrome.storage.local.get('library')).library.pending);
    assert.ok(pending, JSON.stringify(await popup.evaluate(() => chrome.storage.session.get(['paused', 'watch']))));
    assert.equal(pending.items[0].title, '午后小猫');
    assert.equal(pending.items[0].imageKey, 'img_mock_cover');
    assert.doesNotMatch(JSON.stringify(pending), /temporary|tracking|data:image|mock-signing-secret/);
    await popup.evaluate(() => window.testCode = 0);
    await click('stop');
    await wait('1 条待确认');
    await click('retry');
    await wait('群机器人已确认接收');
    assert.deepEqual(await popup.evaluate(() => window.uploads), [{ keys: ['image', 'type'], jpeg: true }]);
    const cards = await popup.evaluate(() => window.mockMessages);
    assert.equal(cards.length, 2);
    assert.ok(cards[0].sign);
    assert.deepEqual(cards[0].card, cards[1].card);
    assert.equal(cards[0].card.card_link.url, 'https://www.tiktok.com' + videoPath(2).split('?')[0]);
    assert.equal(cards[0].card.body.elements[0].img_key, 'img_mock_cover');
    // The first setup page is destroyed before activation. A second start
    // should reuse the grant but still require an explicit click after stop.
    await click('scan');
    await wait('暂无新增');
    await popup.evaluate(async () => {
      const { config } = await chrome.storage.local.get('config');
      config.app = { appId: 'cli_demo', name: 'demo', cutoverAt: Date.now() };
      await chrome.storage.local.set({ config });
      window.confirmations = [];
      window.confirm = message => { window.confirmations.push(message); return true; };
    });
    await click('back');
    responseIds = [2, 1];
    for (const first of [true, false]) {
      await click('prepareAPI');
      await wait('已准备');
      if (first) {
        await popup.check('#autoResume');
        await profile.reload();
      }
      await profile.evaluate(async () => {
        await Promise.all(['/api/favorite/item_list/', '/api/user/collect/item_list/'].map(async path =>
          (await fetch(path + '?cursor=0&secUid=demo')).json()));
      });
      assert.ok(await popup.isChecked('#autoResume'));
      await click('startAPI');
      await wait('已启用登录态接口推送');
      await wait('关闭主页后自动接续。');
      assert.equal(await popup.locator('#stop').innerText(), '关闭监听');
      await click('stop');
      await wait('监听已关闭');
    }
    assert.equal(await popup.evaluate(() => window.confirmations.length), 1);
    assert.equal(await popup.evaluate(() => window.mockMessages.length), 2);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}, 25000);
