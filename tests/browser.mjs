// Build first. Run with CHROMIUM=/path/to/chromium npm run test:browser.
// Playwright is an optional test runner, not an application dependency.
// --assets-only exercises recovery on browsers with and without timing MIME.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = 'http://127.0.0.1:8472';
const fixtures = new Map();
const corrupt = new Map();
function fixture(name) {
  const dir = execFileSync(process.execPath, ['tests/console-' + name + '.mjs', 'dist'], { encoding: 'utf8' }).trim();
  try {
    if (name === 'asset-recovery') {
      for (const path of ['case.html', 'assets/wrong.html', 'assets/truncated.js', 'business.js']) corrupt.set('/' + path, readFileSync(join(dir, path), 'utf8'));
    }
    return readFileSync(join(dir, 'index.html'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
fixtures.set('preview', fixture('preview'));
fixtures.set('inbox', fixture('inbox'));
// Keep the real fixture data, mock transport and app bundle. Only replace
// the fixture's automatic test driver for additional user-initiated checks.
const marker = "run().then(report, error => report('FAIL ' + error.message));";
assert.ok(fixtures.get('preview').includes(marker));
fixtures.set('manual', fixtures.get('preview').replace(marker, '(' + drive.toString() + ')(items);'));

function drive(items) {
  const query = new URLSearchParams(location.search);
  if (query.has('live')) {
    history.replaceState(null, '', '#/aliases');
    items[0].unread = 1;
    window.EventSource = class extends window.EventSource {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        super();
        window.stream = this;
        setTimeout(() => this.dispatchEvent(new Event('ready')), 20);
      }
    };
    window.deliver = unread => {
      const now = Date.now(), { address } = items[0];
      items[0].unread = unread;
      window.stream.dispatchEvent(new MessageEvent('new_mail', { data: JSON.stringify({
        type: 'new_mail', exact: true, addresses: [address], synced_accounts: [1],
        recent: { server_ms: now, partial: true, more: false, items: [{
          alias_id: 1, message_id: unread, account_id: 1, address, is_vaulted: false,
          sender: 'Studio', subject: '项目', note: '', otp: '', archived_ms: now, received_ms: now,
        }] },
      }) }));
    };
  }
  items[0].last_sync_status = 'pending';
  for (const item of items) item.label = '项目 ' + item.id;
  const original = window.fetch;
  const calls = window.calls = [];
  let nextListId = 0;
  window.fetch = async (request, options) => {
    const url = new URL(request.url ?? request, location.href);
    const method = options?.method ?? request.method ?? 'GET';
    if (url.origin !== location.origin) throw Error('non-local request');
    if (query.has('live')) calls.push({ name: url.pathname.split('/').pop() });
    if (query.has('switch') && url.pathname.endsWith('/performance') && method === 'GET') {
      return Response.json({ window: 300, metrics: {}, resources: {
        idle_connected_mailboxes: 6, idle_total_mailboxes: 6, pg_pool_available: 4, pg_pool_size: 5,
      } });
    }
    if (query.has('switch') && url.pathname.endsWith('/inbox') && method === 'GET') {
      return Response.json({ items: [], first_cursor: null, next_cursor: null });
    }
    if (window.holdAliases && url.pathname.endsWith('/aliases')) {
      await window.holdAliases;
      options?.signal?.throwIfAborted();
    }
    const listId = url.pathname.endsWith('/messages') ? ++nextListId : null;
    if (listId) calls.push({ name: 'list', listId, t: performance.now() });
    if (url.pathname.endsWith('/performance') && method === 'POST') {
      calls.push(JSON.parse(options.body));
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/messages/1') && method === 'GET') {
      const detail = { address: items[0].address, alias_id: 1, id: 1, from: 'Studio <demo@example.test>',
        to: items[0].address, received_at: new Date().toISOString(), subject: '长标题项目评审'.repeat(110),
        has_html: false, otp: '123456', attachments: [], text: '测试正文\n'.repeat(120) + '正文末尾' };
      return Response.json(detail);
    }
    const res = await original(request, options);
    if (url.pathname.endsWith('/vault')) {
      const data = await res.json();
      for (const item of data.items) item.note = item.label;
      return Response.json(data);
    }
    if (listId) calls.push({ name: 'response', listId, t: performance.now() });
    return res;
  };
  document.addEventListener('click', event => {
    if (event.target.closest('.mail-read-action')) calls.push({ name: 'click', t: performance.now() });
  }, true);
  if (query.has('wave')) {
    const waves = window.waves = new Set();
    new MutationObserver(() => {
      const d = document.querySelector('.op-mail-surface path')?.getAttribute('d');
      if (d) waves.add(d);
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['d'] });
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM,
  args: ['--disable-background-networking', '--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND'] });
console.log('Chromium', browser.version());
const errors = [];
async function run(name, width, height, query, check) {
  const ctx = await browser.newContext({ viewport: { width, height },
    locale: 'zh-CN', hasTouch: width < 768, reducedMotion: query.includes('reduce') ? 'reduce' : 'no-preference' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(6500);
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  if (name === 'asset-recovery') {
    const supported = await page.evaluate(() => 'contentType' in PerformanceResourceTiming.prototype);
    if (!supported && query === 'case=html') console.warn('PerformanceResourceTiming.contentType is unavailable');
    page.on('console', msg => {
      if (msg.text().startsWith('[console asset]')) console.log(msg.text());
    });
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === root && url.searchParams.has('retry')) console.log('Asset recovery request', url.pathname, url.search);
    });
  }
  const label = (check?.name ?? name) + ':' + width + 'x' + height + (query ? '?' + query : '');
  try {
    // No socket or static server is needed. Only local dist assets are served.
    await ctx.route('**/*', route => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (url.origin === root && (method === 'GET' ||
          (method === 'HEAD' && name === 'asset-recovery' && url.pathname.startsWith('/assets/')))) {
        if (url.pathname === '/') return route.fulfill({ body: fixtures.get(name), contentType: 'text/html; charset=utf-8' });
        if (name === 'asset-recovery' && corrupt.has(url.pathname)) {
          return route.fulfill({ body: method === 'GET' ? corrupt.get(url.pathname) : '',
            contentType: url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' });
        }
        if (name === 'asset-recovery' && /^\/assets\/missing\.(js|css)$/.test(url.pathname))
          return route.fulfill({ status: 404, body: '' });
        if (/^\/assets\/[\w.-]+$/.test(url.pathname)) return route.fulfill({ path: 'dist' + url.pathname });
      }
      failures.push('blocked ' + url.pathname);
      return route.abort();
    });
    await page.goto(root + '/?' + query);
    const result = check ? await check(page) : await page.locator('output').last().innerText({ timeout: 26000 });
    if (!check) assert.match(result, /^PASS/);
    assert.deepEqual(failures, []);
    console.log(check ? 'PASS ' + label : result);
  } catch (error) {
    console.error('FAIL', label, error.message, failures);
    errors.push(label);
  } finally { await ctx.close(); }
}

async function settle(page) {
  await page.locator('.mail-table tr[data-alias-row]').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(450);
}
// Re-run the unmodified fixture drivers, including late table measurement,
// fast switches, deleted and read deliveries, retry states and clipboard denial.
async function originals() {
  for (const [width, height, query] of [
    [320, 740, 'page=island'], [1024, 1200, 'page=vault&compact'], [1512, 900, 'lateheader'],
    [390, 844, 'page=account'], [1512, 900, 'page=island&burst'], [390, 844, 'page=vault&batch'],
  ]) await run('preview', width, height, query);
  for (const width of [390, 1512]) await run('inbox', width, 860, '');
}

// B01 – B03. Slot geometry, wave, controls and pending sync badge.
async function capsule(page) {
  await settle(page);
  await page.locator('.arrival-island').waitFor();
  await page.locator('.arrival-more-btn').focus();
  await page.waitForFunction(() => !document.querySelector('[data-liquid]'));
  const state = await page.evaluate(() => {
    const rect = s => document.querySelector(s).getBoundingClientRect();
    const bar = rect('[data-r51-shell-topbar]'), slot = rect('.op-mail-island-slot');
    const island = rect('.arrival-island'), bell = rect('.op-notice-bell'), status = rect('td.mail-col-status');
    const center = r => (r.left + r.right) / 2;
    const paint = getComputedStyle(document.querySelector('.op-mail-surface'), '::before');
    const header = document.querySelector('[data-r51-shell-topbar]');
    const sides = [header.firstElementChild, header.lastElementChild].map(el => el.getBoundingClientRect());
    const overlap = r => r.left < island.right && r.right > island.left && r.top < island.bottom && r.bottom > island.top;
    const statusLabel = document.querySelector('td.mail-col-status');
    return {
      centered: Math.abs(center(island) - center(slot)) < 1 && !sides.some(overlap),
      inFlow: island.top >= bar.top && island.bottom <= rect('main').top + 1,
      notification: bell.right <= innerWidth && bell.left >= bar.left && bell.width >= 24,
      pending: statusLabel.innerText.trim() === '待同步' && status.width > 0 && statusLabel.scrollWidth <= status.width + 1,
      rounded: parseFloat(paint.borderRadius) >= 16 && paint.backgroundImage.includes('gradient'),
      waves: window.waves.size, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    };
  });
  for (const key of ['centered','inFlow','notification','pending','rounded']) assert.ok(state[key], JSON.stringify(state));
  assert.ok(state.reduced ? state.waves === 0 : state.waves > 1, JSON.stringify(state));
  await page.locator('.arrival-more-btn').click();
  await page.locator('.arrival-island[data-expanded] .arrival-collapse').click();
  await page.locator('.arrival-more-btn:focus').waitFor();
  return state;
}

// B04 – B05. Vault scrolls inside the table at all viewport widths.
// Reuse the real account-query navigation, without touching any saved account.
async function vault(page) {
  await settle(page);
  const grid = page.locator('.vault-folder-grid');
  if (!await grid.isVisible()) await page.locator('.vault-folder-toggle').click();
  await grid.waitFor();
  const state = await page.evaluate(() => {
    const node = s => document.querySelector(s);
    const bounds = s => node(s).getBoundingClientRect();
    const nav = bounds('.op-sidebar-sheet-r51'), bar = bounds('[data-r51-shell-topbar]'), main = bounds('main');
    const grid = node('.vault-folder-grid');
    const cards = [...grid.querySelectorAll('.vault-folder-card')].map(c => c.getBoundingClientRect());
    const container = grid.closest('.vault-category-panel').getBoundingClientRect().width;
    const columns = cards.filter(c => Math.abs(c.y - cards[0].y) < 1).length;
    const port = node('.vault-table-panel [data-slot="table-container"]');
    const thumb = getComputedStyle(grid, '::-webkit-scrollbar-thumb').backgroundColor;
    port.addEventListener('scroll', () => { window.tableMoved = true; }, { once: true });
    port.scrollTop = 190;
    return {
      columns, expected: 1 + [520,820,1080].filter(n => container >= n).length,
      count: cards.length, container, thumb,
      boundary: (nav.width > 0) === (innerWidth >= 1024) && nav.right <= main.left + 1,
      aligned: Math.abs(bar.left - main.left) <= 1 && Math.abs(bar.right - main.right) <= 1,
      before: port.scrollTop,
    };
  });
  assert.equal(state.columns, state.expected, JSON.stringify(state));
  assert.ok(state.boundary && state.aligned && state.before > 0, JSON.stringify(state));
  assert.notEqual(state.thumb, 'rgba(0, 0, 0, 0)');
  await page.waitForFunction(() => window.tableMoved);
  await page.evaluate(() => { location.hash = '#/vault?account=1'; });
  await page.waitForFunction(() => !scrollY && !document.querySelector('main').scrollTop &&
    !document.querySelector('.vault-table-panel [data-slot="table-container"]').scrollTop);
  return state;
}

// B06 – B07. Rendered first glyph and bulk controls, across the card/table switch.
async function actions(page) {
  await settle(page);
  const row = page.locator('[data-alias-row="1"]');
  const text = await row.locator('.mail-address-cell button').evaluate(el => {
    const range = document.createRange();
    const first = el.querySelector('span');
    range.setStart(first.firstChild, 0);
    range.setEnd(first.firstChild, 1);
    const glyph = range.getBoundingClientRect();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = getComputedStyle(first).font;
    // Mobile spans can wrap and allow visible overflow. Measure the glyph
    // against the nearest actual clipping ancestor rather than assuming padding.
    let clip = first;
    while (clip.parentElement && getComputedStyle(clip).overflowX === 'visible') clip = clip.parentElement;
    const left = glyph.left - ctx.measureText(range.toString()).actualBoundingBoxLeft;
    return [left - clip.getBoundingClientRect().left, glyph.width, first.clientWidth, el.getAttribute('aria-label')];
  });
  assert.ok(text[0] >= 0 && text[1] > 0 && text[1] <= text[2] && text[3] === 'atelier.0@relay.icloud.example', JSON.stringify(text));
  await row.getByRole('checkbox').click();
  await page.locator('.mail-batch-bar').waitFor();
  const position = await page.evaluate(() => {
    const strip = document.querySelector('.mail-batch-bar');
    return [getComputedStyle(strip).position, strip.getBoundingClientRect().bottom, document.querySelector('.mail-table').getBoundingClientRect().top];
  });
  assert.ok(!['fixed','absolute'].includes(position[0]) && position[1] <= position[2] + 1, JSON.stringify(position));
  await row.getByRole('checkbox').click();
  await page.locator('.mail-batch-bar').waitFor({ state: 'hidden' });
  await row.locator('#alias-more-1').click();
  const link = page.getByRole('menuitem', { name: '复制查看链接' });
  await link.waitFor();
  assert.ok(await link.locator('svg.lucide-link-2').isVisible(), await link.innerHTML());
  await page.keyboard.press('Escape');
  // A menu may retire after blur, but a dialog opened from it must still
  // be able to return focus to the very same trigger after its exit.
  await page.waitForFunction(() => document.activeElement.id === 'alias-more-1');
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: '编辑邮箱标签' }).click();
  await page.getByRole('dialog', { name: '编辑邮箱标签' }).waitFor();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement.id === 'alias-more-1');
  return { text, position };
}

// B08 – B09. A trusted click initiates the list transfer. The local fixture
// intentionally holds the response. The app's timing must include that wait.
async function drawer(page) {
  await settle(page);
  await page.locator('[data-alias-row="1"] .mail-read-action').click();
  await page.locator('.inbox-drawer-thread-hit').first().click();
  await page.locator('.inbox-reader-body pre').waitFor();
  await page.waitForFunction(() => window.calls.some(c => c.name === 'list_ms'));
  const calls = await page.evaluate(() => window.calls);
  const index = calls.findIndex(c => c.name === 'click');
  assert.ok(index >= 0 && calls[index + 1]?.name === 'list', JSON.stringify(calls));
  // A background preview may finish between the click and the drawer response.
  const response = calls.find(c => c.name === 'response' && c.listId === calls[index + 1].listId);
  assert.ok(response, JSON.stringify(calls));
  const elapsed = response.t - calls[index].t;
  const measured = calls.find(c => c.name === 'list_ms').ms;
  assert.ok(elapsed >= 350 && measured + 2 >= elapsed, JSON.stringify(calls));
  const state = await page.evaluate(() => {
    const outer = document.querySelector('.inbox-reader-content');
    const body = outer.querySelector('.inbox-reader-body');
    const text = body.querySelector('pre'), inner = text.parentElement;
    body.scrollIntoView({ block: 'center', behavior: 'instant' });
    inner.scrollTop = inner.scrollHeight;
    const box = body.getBoundingClientRect();
    return {
      accessible: box.top >= 0 && box.bottom <= innerHeight + 1 && body.clientHeight >= 178 && outer.scrollTop > 0,
      last: text.textContent.includes('正文末尾') && inner.scrollTop > 0 && text.getBoundingClientRect().bottom <= box.bottom + 1,
    };
  });
  assert.ok(state.accessible && state.last, JSON.stringify(state));
  return { elapsed, measured };
}

async function liveMailbox(page) {
  await settle(page);
  const take = () => page.evaluate(() => window.calls.splice(0).map(c => c.name));
  const count = n => page.waitForFunction(n =>
    document.querySelector('[data-alias-row="1"] .op-unread-pill')?.textContent === n + ' 封未读', n);
  const visible = hidden => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    if (!hidden) window.dispatchEvent(new Event('focus'));
  }, hidden);
  await count(1);
  await take();
  await page.evaluate(() => window.deliver(2));
  await count(2);
  await page.waitForTimeout(450);
  assert.ok(!(await take()).includes('aliases'));
  await visible(true);
  await page.evaluate(() => window.deliver(3));
  await page.waitForTimeout(550);
  const hidden = await take();
  assert.ok(!hidden.some(k => ['aliases', 'messages', 'unread', 'recent-arrivals'].includes(k)), hidden.join(','));
  await visible(false);
  await count(3);
  await page.waitForTimeout(450);
  const restored = await take();
  assert.equal(restored.filter(k => k === 'aliases').length, 1);
  const last = page.locator('[data-alias-row="30"]');
  assert.equal(await page.locator('tr[data-alias-row]').count(), 30);
  assert.ok((await last.locator('.mail-col-address').textContent()).includes('atelier.29@relay.icloud.example'));
  const table = page.locator('.aliases-table');
  const height = await table.evaluate(el => el.getBoundingClientRect().height);
  await last.scrollIntoViewIfNeeded();
  await last.locator('.mail-read-action').waitFor();
  assert.equal(await table.evaluate(el => el.getBoundingClientRect().height), height);
  await page.locator('[data-alias-row="29"]').press('ArrowDown');
  assert.ok(await last.evaluate(row => row === document.activeElement));
  const checkbox = last.getByRole('checkbox');
  await checkbox.click();
  assert.ok(await checkbox.isChecked());
  await checkbox.click();
  assert.ok(!await checkbox.isChecked());
  await checkbox.press('Space');
  assert.ok(await checkbox.isChecked());
  await checkbox.press('Enter');
  assert.ok(await checkbox.isChecked());
  await checkbox.press('Space');
  assert.ok(!await checkbox.isChecked());
}

async function switchLists(page) {
  const link = name => page.locator('aside a[href="#/' + name + '"]');
  const ready = name => page.locator('main [data-route-ready="' + name + '"]');
  const panel = page.getByRole('region', {name: '浏览器性能'});
  const openPanel = async () => {
    await link('settings').click();
    await page.getByRole('tab', {name: '性能监控'}).click();
    await panel.waitFor();
  };
  const control = name => panel.getByRole('button', {name, exact: true}).click();
  await settle(page);
  await openPanel();
  assert.match(await panel.innerText(), /未开启/);
  assert.equal(await panel.locator('dl').count(), 0);
  await control('开始采样');
  await link('vault').click();
  await ready('vault').waitFor();
  // Simulate a focus revalidation, so the next click needs fresh data.
  const deferList = () => page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    window.calls.length = 0;
    window.holdAliases = new Promise(resolve => { window.resumeAliases = resolve; });
  });
  await deferList();
  const held = await page.evaluate(async () => {
    document.querySelector('aside a[href="#/aliases"]').click();
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    await frame();
    const visible = !!document.querySelector('[data-route-ready="vault"] .mail-read-action')?.getClientRects().length;
    window.resumeAliases();
    return visible;
  });
  assert.ok(held, 'the previous list must remain visible during a short miss');
  await ready('aliases').waitFor();
  assert.equal(await ready('aliases').locator('tr[data-alias-row]').count(), 30);
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.name === 'aliases').length), 1);
  await link('inbox').click();
  await ready('inbox').waitFor();
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.name === 'inbox').length), 1);
  await openPanel();
  const details = await panel.innerText();
  assert.match(details, /采样中/);
  assert.match(details, /外部邮箱 · 1 次/);
  assert.match(details, /自用收藏 · 1 次/);
  assert.match(details, /收件箱 · 1 次/);
  assert.match(details, /帧间隔 P95/);
  assert.match(details, /请求 [\d.]+ ms · 准备 [\d.]+ ms/);
  assert.match(details, /内容就绪 [\d.]+ ms/);
  assert.equal(await panel.locator('.browser-performance-phases dt').count(), 4);
  // With no cache sample, the two gauges should occupy the full desktop row.
  const gauges = page.locator('.console-perf-ratios-grid');
  await gauges.getByText('数据库连接池空闲率').waitFor();
  assert.ok(await gauges.evaluate(grid => {
    const [left, right] = [...grid.children].map(card => card.getBoundingClientRect());
    return grid.childElementCount === 2 && Math.abs(left.width - right.width) < 1 &&
      Math.abs(right.right - left.left - grid.clientWidth) < 1;
  }));
  await control('暂停采样');
  assert.match(await panel.innerText(), /已暂停/);
  await control('继续采样');
  assert.match(await panel.innerText(), /外部邮箱 · 1 次/);
  await control('暂停采样');
  await control('清空样本');
  await control('开始采样');
  assert.match(await panel.innerText(), /外部邮箱 · 0 次/);

  // A stalled read must eventually reveal loading feedback, then deliver the
  // same request to the mounted page. No second read or stale rows.
  await deferList();
  await link('aliases').click();
  await page.locator('.aliases-table [data-slot="skeleton"]').first().waitFor();
  assert.equal(await ready('aliases').count(), 0);
  await page.evaluate(() => window.resumeAliases());
  await ready('aliases').waitFor();
  assert.equal(await page.evaluate(() => window.calls.filter(c => c.name === 'aliases').length), 1);
}

async function geometry() {
  await run('manual', 1536, 718, 'page=vault&live&switch', switchLists);
  await run('manual', 1440, 860, 'live', liveMailbox);
  for (const width of [320, 390, 1023, 1024, 1512]) {
    await run('manual', width, 800, 'page=island&wave' + (width === 390 ? '&reduce' : ''), capsule);
    await run('manual', width, 800, 'page=vault', vault);
    await run('manual', width, 800, '', actions);
    await run('manual', width, 640, '', drawer);
  }
}
try {
  if (process.argv.includes('--assets-only')) {
    fixtures.set('asset-recovery', fixture('asset-recovery'));
    for (const scenario of ['html', 'entry-html', 'css-html', 'clean', 'truncated', 'digest',
      'entry', 'entry-persistent', 'entry-css', 'login', 'js', 'child', 'css', 'shared',
      'persistent', 'offline', 'business', 'api']) {
      await run('asset-recovery', 1280, 880, 'case=' + scenario);
    }
  } else {
    await geometry();
    await originals();
  }
} finally { await browser.close(); }
assert.deepEqual(errors, []);
