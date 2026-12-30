// Driven only by the isolated browser tests. No saved login, public host, mock
// mailbox, custom EventSource or mocked clipboard is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = createRequire(import.meta.url)('playwright');
const pipe = createInterface({ input: process.stdin });
const input = pipe[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await input.next()).value);
const { base, password, guest, short, token } = await receive();
if (guest) assert.match(guest, /^http:\/\/127\.0\.0\.1:\d+$/);
else assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/admin\/$/);
const origin = new URL(guest ?? base).origin;
const latency = process.env.YUOND_LATENCY_702 === 'true';
const headful = process.env.YUOND_HEADFUL === 'true';
// Attach without Playwright forcing every tab to be focused. Only use a
// fresh temporary profile and the local debugging port allocated to it.
const profile = await mkdtemp(join(tmpdir(), 'mail-browser-'));
const chrome = spawn(process.env.CHROMIUM, [
  '--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
  '--disable-extensions', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-backgrounding-occluded-windows',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ...(headful ? [] : ['--headless', '--no-sandbox']), 'about:blank',
], {stdio:'ignore'});
let browser;
async function connect() {
  let port;
  await until(async () => {
    if (chrome.exitCode !== null) throw Error('browser exited at startup');
    try { port = (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]; }
    catch { return false; }
    return /^\d+$/.test(port);
  }, 'no local browser debugging endpoint');
  return chromium.connectOverCDP('http://127.0.0.1:' + port, { noDefaults:true, timeout:12000 });
}
const metric = text => console.log('metric ' + text);
const failures = [];
const clients = [];
let stage = 'login';
async function until(predicate, label) {
  const deadline = performance.now() + 12000;
  while (!await predicate()) {
    if (performance.now() > deadline) throw Error(label);
    await delay(40);
  }
}
const code = n => String(846000 + n);
const subject = n => 'Delivery ' + String(n).padStart(2, '0');
async function send(n) {
  console.log('send');
  const result = await receive();
  assert.equal(result.n, n);
  return result;
}

async function login(mobile) {
  const context = mobile ? await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  }) : browser.contexts()[0];
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const session = await context.newCDPSession(page);
  const events = [], clocks = new Map(), snapshots = new Map(), records = new Map();
  if (!mobile) {
    await page.setViewportSize({width:1440,height:900});
    await session.send('Emulation.setFocusEmulationEnabled', {enabled:true});
  }
  await session.send('Network.enable');
  session.on('Network.requestWillBeSent', msg => {
    if (msg.request.url.split('?')[0] === base + 'api/v1/mail-box/events') {
      clocks.set(msg.requestId, msg.wallTime - msg.timestamp);
    }
    if (msg.request.url === base + 'api/v1/mail-box/recent-arrivals') {
      snapshots.set(msg.requestId, msg.wallTime - msg.timestamp);
    }
  });
  // Use Chromium's monotonic network clock for both SSE and list completion.
  // Routing can delay Playwright's timing event beyond the first visible frame.
  session.on('Network.loadingFailed', msg => snapshots.delete(msg.requestId));
  session.on('Network.loadingFinished', async msg => {
    const clock = snapshots.get(msg.requestId);
    if (clock == null) return;
    snapshots.delete(msg.requestId);
    const snapshot = (clock + msg.timestamp) * 1000;
    try {
      const {body, base64Encoded} = await session.send('Network.getResponseBody', {requestId: msg.requestId});
      const {items} = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString() : body);
      for (const item of items) {
        if ((records.get(item.subject)?.snapshot ?? Infinity) > snapshot) {
          records.set(item.subject, {archive:item.archived_ms, snapshot});
        }
      }
    } catch { /* An interrupted request cannot serve as timing evidence. */ }
  });
  session.on('Network.eventSourceMessageReceived', msg => {
    const clock = clocks.get(msg.requestId);
    if (msg.eventName === 'vault_changed' && msg.data.trim() !== '{}') failures.push('vault disclosure');
    if (clock == null) return;
    const at = (clock + msg.timestamp) * 1000;
    const payload = JSON.parse(msg.data);
    if (msg.eventName === 'new_mail' && payload.recent) {
      const {items, partial, more} = payload.recent;
      const item = items?.[0];
      if (!partial || more || items.length !== 1 || item.is_vaulted ||
          payload.trace?.message_id !== item.message_id || payload.trace?.alias_id !== item.alias_id ||
          !/^[a-f0-9]{32}$/.test(payload.trace?.id)) failures.push('invalid delta or trace');
      else records.set(item.subject,{archive:item.archived_ms,snapshot:at,push:true});
    }
    events.push({ name: msg.eventName, at });
  });
  page.on('pageerror', () => failures.push('page error'));
  page.on('response', response => {
    if (response.status() >= 500) failures.push('HTTP ' + response.status());
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && !url.pathname.endsWith('/sync')) return route.continue();
    failures.push('external request or manual sync');
    return route.abort();
  });
  await page.goto(base);
  await page.locator('#login-username').fill('test-admin');
  await page.locator('#login-password').fill(password);
  await page.locator('.ym-submit').click();
  await overview(page, 0);
  const ready = () => events.filter(e => e.name === 'ready').length;
  await until(ready, 'missing authenticated SSE handshake');
  clients.push({page, events, records});
  return { context, session, page, events, records, ready };
}

async function overview(page, n) {
  await page.locator('[aria-label="查看外部 ' + n + ' 封未读邮件"]').first().waitFor({state:'attached'});
}

async function island(page, n) {
  const handle = await page.waitForFunction(otp => {
    const action = document.querySelector('.arrival-island .arrival-code-slot .op-code-copy');
    if (!action || action.disabled || document.hidden ||
        action.querySelector('.op-code-digits')?.textContent !== otp) return false;
    const { x, y, width, height } = action.getBoundingClientRect();
    if (!width || !height || !action.contains(document.elementFromPoint(x+width/2, y+height/2))) return false;
    for (let el = action; el; el = el.parentElement) {
      if (+getComputedStyle(el).opacity < 0.5) return false;
    }
    return performance.timeOrigin + performance.now();
  }, code(n));
  const at = await handle.jsonValue();
  await handle.dispose();
  return at;
}

async function regular(client, n) {
  stage = 'delivery ' + n;
  const {page, events, records} = client;
  await page.bringToFront();
  const offset = events.length;
  const {sentUS, smtpUS} = await send(n);
  let coveredAt;
  if (n === 1) {
    const first = await page.waitForFunction(() => {
      const action = document.querySelector('.arrival-island .op-code-copy');
      if (!action) return false;
      const { x, y, width, height } = action.getBoundingClientRect();
      const hit = document.elementFromPoint(x+width/2, y+height/2);
      const toast = hit?.closest('[data-sonner-toast]');
      return { covered:toast?.textContent?.includes('登录成功') ?? false, at:performance.timeOrigin + performance.now() };
    });
    const { covered, at } = await first.jsonValue();
    await first.dispose();
    if (covered) coveredAt = at;
    metric('first_button_ms=' + (at - sentUS/1000).toFixed(2) + ' login_overlay=' + Number(covered));
  }
  const visible = await island(page, n);
  if (coveredAt) assert.ok(visible - coveredAt < 1500, 'login toast blocked the copy action');
  await until(() => records.has(subject(n)), 'missing arrival snapshot');
  const sent = sentUS / 1000;
  const sse = events.slice(offset).find(e => e.name === 'new_mail' && e.at >= sent);
  assert.ok(sse && sse.at <= visible + 1, 'island must follow native SSE');
  const {archive: archived, snapshot, push} = records.get(subject(n));
  if (latency) assert.equal(push,true,'missing single-message push');
  assert.ok(archived >= Math.floor(sent) && archived <= visible + 1);
  assert.ok(snapshot >= sent - 1 && snapshot <= visible + 10, 'invalid snapshot clock');
  assert.ok(visible - sent < 12000);
  metric('mail=' + n + ' smtp_ms=' + (smtpUS/1000).toFixed(2) +
    ' archive_ms=' + (archived-sent).toFixed(2) + ' sse_ms=' + (sse.at-sent).toFixed(2) +
    ' snapshot_ms=' + (snapshot-sent).toFixed(2) + ' usable_ms=' + (visible-sent).toFixed(2));
  return visible-sent;
}

async function verifyHistory(page, n) {
  await page.bringToFront();
  await page.locator('.op-notice-bell:visible').first().click();
  const details = page.locator('.op-notices .op-notice-detail');
  await until(async () => await details.count() === n, 'missing or duplicated notifications');
  assert.deepEqual((await details.allTextContents()).sort(), Array.from({ length: n }, (_, i) => subject(i + 1)));
  await page.keyboard.press('Escape');
  await page.locator('.op-notices').waitFor({state:'hidden'});
}

async function crossSession(a, b) {
  stage = 'two-session read receipt';
  for (const {page} of [a,b]) {
    await page.goto(base + '#/inbox');
    await until(async () => await page.locator('.history-panel .op-notice').count() === 9, 'incomplete inbox');
  }
  const row = page => page.locator('.history-panel .op-notice').filter({hasText:subject(2)});
  const agree = read => until(async () => {
    for (const {page} of [a,b]) {
      if (await row(page).getAttribute('data-read') !== String(read)) return false;
      if (!await page.locator('.history-page [title="外部未读 ' + (read ? 8 : 9) + ' 封"]').count()) return false;
    }
    return true;
  }, 'stale read state');
  await agree(false);
  let dropped = 0, writes = 0;
  const matcher = /\/messages\/\d+\/read\?/;
  a.page.on('request', req => { if (matcher.test(req.url()) && req.method() === 'POST') writes++; });
  await a.page.route(matcher, async route => {
    // Commit the real write, then drop only the HTTP acknowledgement.
    const response = await route.fetch({maxRedirects:0});
    if (response.status() === 204) dropped++;
    await route.abort('connectionreset');
  }, {times:1});
  await a.page.bringToFront();
  await row(a.page).locator('.op-notice-toggle').click();
  await agree(true);
  assert.equal(dropped, 1);
  await b.page.bringToFront();
  await row(b.page).locator('.op-notice-toggle').tap();
  await agree(false);
  assert.equal(writes, 1, 'a lost response must not replay the write');
  metric('lost_ack=1 read_writes=1 session_flags=converged');
}

async function vaultDelivery(a, b) {
  stage = 'vault membership';
  await a.page.bringToFront();
  const move = async () => {
    const offset = a.events.length;
    console.log('vault');
    assert.equal((await receive()).vault, true);
    await until(() => a.events.slice(offset).some(e => e.name === 'resync_required'), 'missing resync');
  };
  const counts = async n => {
    for (const {page} of [a,b]) {
      await page.locator('.history-page [title="外部未读 0 封"]').waitFor({state:'attached'});
      await page.locator('.history-page [title="自用未读 ' + n + ' 封"]').waitFor({state:'attached'});
    }
  };
  await move();
  await counts(9);
  for (const {page} of [a,b]) {
    await until(async () => await page.locator('.history-panel .op-notice-vault').count() === 9, 'stale mailbox scope');
  }
  const search = a.page.getByPlaceholder('发件人、主题或收件地址…');
  const filtered = a.page.waitForResponse(r => r.url().includes('/inbox?') && r.url().includes('Delivery') && r.ok());
  await search.fill('Delivery');
  await search.blur();
  await filtered;
  stage = 'vault delivery';
  const offset = a.events.length;
  await send(10);
  await island(a.page,10);
  await counts(10);
  assert.ok(a.events.slice(offset).some(e => e.name === 'vault_changed'));
  assert.ok(!a.events.slice(offset).some(e => e.name === 'new_mail'));
  const news = a.page.getByLabel('有新邮件，查看最新');
  await news.waitFor();
  // Publish a second, content-free invalidation without changing membership.
  // Keep the same pinned history and do not replay the most recent reminder.
  stage = 'duplicate invalidation';
  await a.page.locator('.arrival-island').waitFor({state:'hidden'});
  const refreshed = a.page.waitForResponse(r => r.url().endsWith('/recent-arrivals') && r.ok());
  await move();
  await refreshed;
  await delay(550);
  assert.equal(await search.inputValue(), 'Delivery');
  assert.equal(await a.page.locator('.history-panel .op-notice-vault').count(), 9);
  assert.equal(await a.page.locator('.arrival-island:visible').count(), 0);
  await news.click();
  await until(async () => await a.page.locator('.history-panel .op-notice-vault').count() === 10, 'missing vault mail');
  metric('vault=10 redacted=1 pinned=9 replayed=0');
}

async function measureLatency() {
  const a=await login(false);
  await a.page.bringToFront();
  await a.page.mouse.move(40,620);
  await a.page.locator('[data-sonner-toast]').filter({hasText:'登录成功'}).waitFor({state:'detached'});
  let snapshots=0;
  a.page.on('request', r => {
    if (new URL(r.url()).pathname.endsWith('/recent-arrivals')) snapshots++;
  });
  const times=[];
  for (let n=1;n<=12;n++) {
    times.push(await regular(a,n));
    await overview(a.page,n);
    await delay(750);
  }
  await verifyHistory(a.page,12);
  const sorted=times.slice().sort((a,b)=>a-b);
  const percentile=p=>sorted[Math.ceil(p*times.length)-1].toFixed(2);
  metric('latency702=12 p50_ms='+percentile(.50)+' p95_ms='+percentile(.95)+
    ' under300='+times.filter(t=>t<300).length+' list_fetches='+snapshots);
  assert.deepEqual(failures,[]);
}
async function adminDelivery() {
  const a = await login(false), b = await login(true);
  const both = n => Promise.all([overview(a.page,n), overview(b.page,n)]);
  await regular(a,1);
  await both(1);
  stage = 'clipboard';
  await a.page.locator('.arrival-island .op-code-copy').click();
  await a.page.locator('.arrival-island [data-copied=true]').waitFor();
  assert.equal(await a.page.evaluate(() => navigator.clipboard.readText()) === code(1), true);
  await a.page.mouse.move(40, 620);
  metric('clipboard=ok');
  for (const n of [2,3]) {
    await regular(a,n);
    await both(n);
  }
  stage = 'burst';
  for (const n of [4,5,6]) await send(n);
  await both(6);
  await island(a.page, 6);
  await verifyHistory(a.page, 6);
  metric('burst=3 distinct_notices=6');

  stage = 'offline';
  const handshakes = b.ready();
  await b.context.setOffline(true);
  await b.page.waitForFunction(() => !navigator.onLine);
  await send(7);
  await overview(a.page,7);
  await overview(b.page,6);
  const online = performance.now();
  await b.context.setOffline(false);
  await b.page.bringToFront();
  await island(b.page,7);
  await overview(b.page,7);
  await until(() => b.ready() > handshakes, 'SSE did not reconnect');
  metric('reconnected=1 catchup_ms=' + (performance.now()-online).toFixed(2));

  stage = 'background';
  await a.page.bringToFront();
  await a.session.send('Emulation.setFocusEmulationEnabled', {enabled:false});
  const other = await a.context.newPage();
  await other.bringToFront();
  if (!headful) {
    // Headless Shell has no tab strip. Use Chromium's native lifecycle to
    // hide then resume the renderer, leaving it hidden for the delivery.
    await a.session.send('Page.setWebLifecycleState', {state:'frozen'});
    await a.session.send('Page.setWebLifecycleState', {state:'active'});
  }
  await until(() => a.page.evaluate(() => document.hidden), 'native tab did not hide');
  await send(8);
  await overview(b.page,8);
  await delay(7100); // exceed the 6.5s compact notification lifetime
  assert.equal(await a.page.evaluate(() => document.hidden), true);
  await a.page.bringToFront();
  if (headful) await until(() => a.page.evaluate(() => !document.hidden), 'native tab did not return');
  await a.session.send('Emulation.setFocusEmulationEnabled', {enabled:true});
  await island(a.page,8);
  await overview(a.page,8);
  await other.close();
  metric('background_recovered=1 native_visibility=1 headed=' + Number(headful));
  await a.page.mouse.move(40, 620);
  await regular(a,9);
  await both(9);
  await verifyHistory(a.page,9);
  await verifyHistory(b.page,9);
  await crossSession(a,b);
  await vaultDelivery(a,b);
  assert.deepEqual(failures,[]);
}
try {
  browser = await connect();
  metric('chromium=' + browser.version());
  if (guest) {
    const { publicDelivery } = await import('./public-delivery85.mjs');
    await publicDelivery({browser, headful, guest, short, token, send, receive, until, subject, metric,
      stage: value => { stage = value; }});
  } else if (latency) await measureLatency();
  else await adminDelivery();
  console.log('verified');
} catch (e) {
  // Only emit the stage and a redacted first line; never log form values.
  const reason = guest ? 'public check failed at ' + (String(e.stack).match(/public-delivery85.mjs:\d+/)?.[0] ?? 'browser') : String(e.message).split('\n')[0].replaceAll(password, '[redacted]').replaceAll(new URL(base).pathname,'/local/');
  console.error('browser check failed at ' + stage + ': ' + reason);
  for (const {page,events,records} of clients) {
    const state = await page.evaluate(() => ({
      hidden:document.hidden, focus:document.activeElement?.tagName,
      island:!!document.querySelector('.arrival-island'), codes:document.querySelectorAll('.arrival-island .op-code-digits').length,
      rows:document.querySelectorAll('.history-panel .op-notice').length,
      vault:document.querySelectorAll('.history-panel .op-notice-vault').length,
      stats:[...document.querySelectorAll('.history-page .mail-stat-row [title]')].map(e=>e.title.match(/[0-9]+/)?.[0]),
    })).catch(()=>null);
    console.error(JSON.stringify({count:records.size,signals:events.map(e=>e.name), state, failures}));
  }
  process.exitCode = 1;
} finally {
  pipe.close();
  process.stdin.destroy();
  await browser?.close();
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill();
    await exited;
  }
  await rm(profile, {recursive:true, force:true, maxRetries:3});
}
