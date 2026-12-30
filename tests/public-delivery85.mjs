// Public-reader branch of the isolated Maddy test. Hold two real HTTP
// responses at the browser boundary. The server owns all data and SSE frames.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function publicDelivery({browser, headful, guest, short, token, send, receive, until, subject, metric, stage}) {
  const failures = [];
  function fail(category) {
    failures.push(category);
    metric('public_failure=' + category);
  }
  // A fresh headful Chrome can start built-in extension workers. Never
  // accept a web worker, including one from another HTTP origin. Keep the
  // native desktop context to observe real tab visibility without forced focus.
  const webWorker = worker => !/^(chrome-extension|chrome):/.test(worker.url());
  const noWorkers = async page => {
    assert.equal(page.context().serviceWorkers().filter(webWorker).length, 0);
    assert.equal(await page.evaluate(async () =>
      (await navigator.serviceWorker.getRegistrations()).length), 0);
  };
  async function visit(path, mobile) {
    const context = mobile ? await browser.newContext({
      viewport:{width:390,height:844}, isMobile:true, hasTouch:true,
    }) : browser.contexts()[0];
    // Playwright's serviceWorkers: 'block' injects a navigator.serviceWorker
    // read into every document. The sandboxed mail iframe correctly rejects
    // that access. Bypass workers at the network layer in both clean contexts.
    assert.equal(context.serviceWorkers().filter(webWorker).length, 0);
    context.on('serviceworker', worker => { if (webWorker(worker)) fail('worker_started'); });
    await context.route('**/*', route => {
      if (!route.request().serviceWorker()) return route.fallback();
      fail('worker_request');
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const session = await context.newCDPSession(page);
    if (!mobile) {
      await page.setViewportSize({width:1440,height:900});
      await session.send('Emulation.setFocusEmulationEnabled', {enabled:true});
    }
    let ready = 0, live = 0, lists = 0, held = false, subscribed = false;
    const events = new Set();
    await session.send('Network.enable');
    await session.send('Network.setBypassServiceWorker', {bypass:true});
    session.on('Network.requestWillBeSent', e => {
      if (new URL(e.request.url).pathname.endsWith('/events')) events.add(e.requestId);
    });
    session.on('Network.eventSourceMessageReceived', e => {
      if (!events.has(e.requestId)) return;
      if (e.eventName === 'ready') ready++;
      if (e.eventName === 'new_mail') live++;
    });
    const listGate = Promise.withResolvers(), eventGate = Promise.withResolvers();
    page.on('pageerror', () => fail(mobile ? 'mobile_runtime' : 'desktop_runtime'));
    page.on('response', r => { if (r.status() >= 500) fail('server_' + r.status()); });
    await page.route('**/*',async route => {
      const req = route.request(), url = new URL(req.url());
      const violation = url.origin !== guest ? 'origin' : req.method() !== 'GET' ? 'method' :
        url.pathname.includes('/admin/') ? 'admin' : await req.headerValue('cookie') ? 'cookie' :
        await req.headerValue('authorization') ? 'auth' : null;
      if (violation) {
        fail('request_' + violation);
        return route.abort();
      }
      if (url.pathname.endsWith('/events') && !subscribed) {
        subscribed = true;
        await eventGate.promise;
      }
      if (url.pathname.endsWith('/messages') && ++lists === 1) {
        const response = await route.fetch({maxRedirects:0});
        if (!response.ok() || (await response.json()).messages?.length !== 0) fail('bad_starting_list');
        held = true;
        await listGate.promise;
        return route.fulfill({response});
      }
      return route.continue();
    });
    await page.goto(guest + path);
    await noWorkers(page);
    await until(() => held && subscribed, 'missing first requests');
    const rows = page.locator('.reader-row .reader-open');
    const expect = async n => {
      await until(async () => (await rows.count()) === n, 'wrong public row count');
      const subjects = await rows.locator('span[dir=auto]').allTextContents();
      assert.deepEqual(subjects, Array.from({length:n}, (_, i) => subject(n - i)));
    };
    return { context, page, session, expect, counts:()=>({ready,live,lists}),
      async release() {
        eventGate.resolve();
        await until(() => ready === 1, 'missing public handshake');
        await page.getByText('实时接收',{exact:true}).waitFor();
        listGate.resolve();
        await expect(1);
        assert.ok(lists >= 2);
      },
    };
  }

  stage('guest links');
  assert.ok(/^\/html\/[A-Za-z0-9]{8,16}$/.test(short));
  assert.ok(/^\/api\/v1\/view\?token=/.test(token));
  const a = await visit(short,false), b = await visit(token,true);
  const both = async n => Promise.all([a.expect(n),b.expect(n)]);
  stage('public handshake before first response');
  // The two initial lists are empty. Mail #1 commits and the event is
  // processed before either SSE connection is allowed to subscribe.
  await send(1);
  await Promise.all([a.release(), b.release()]);
  metric('public_race=2/2 real_snapshots=1');

  stage('public reconnect');
  await b.context.setOffline(true);
  await b.page.waitForFunction(() => !navigator.onLine);
  await send(2);
  await a.expect(2);
  await b.expect(1);
  const start = performance.now();
  await b.context.setOffline(false);
  await until(() => b.counts().ready > 1, 'no public reconnect');
  await b.expect(2);
  metric('public_reconnect_ms=' + (performance.now()-start).toFixed(2));
  await b.page.bringToFront();
  const live = b.counts().live;
  await send(3);
  await both(3);
  await until(() => b.counts().live > live, 'no push after reconnect');
  await b.page.bringToFront();
  const getTiming = () => b.page.evaluate(() => performance.getEntriesByName('yuond.reader.visible','measure')
    .filter(e=>/^[a-f0-9]{32}$/.test(e.detail.id) && e.detail.sent_ms>0).map(e=>e.duration));
  await until(async () => (await getTiming()).length===1, 'missing public foreground measurement');
  metric('reader_sse_to_row_ms='+(await getTiming())[0].toFixed(2));
  await b.page.locator('.reader-open').first().tap();
  await b.page.locator('article h3').filter({hasText:subject(3)}).waitFor();
  await b.page.getByLabel('返回列表').tap();

  stage('public background');
  await a.page.bringToFront();
  await a.session.send('Emulation.setFocusEmulationEnabled',{enabled:false});
  const other = await a.context.newPage();
  await other.bringToFront();
  if (!headful) {
    await a.session.send('Page.setWebLifecycleState',{state:'frozen'});
    await a.session.send('Page.setWebLifecycleState',{state:'active'});
  }
  await until(() => a.page.evaluate(() => document.hidden), 'public tab not hidden');
  await send(4);
  await b.expect(4);
  await a.page.bringToFront();
  if (headful) await until(() => a.page.evaluate(() => !document.hidden), 'tab stayed hidden');
  await a.session.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  await both(4);
  await other.close();

  stage('public idle');
  await delay(800);
  const requests = [a.counts().lists,b.counts().lists];
  await delay(10500); // exceeds fallback interval; an open stream should be quiet
  assert.deepEqual([a.counts().lists,b.counts().lists],requests);
  stage('public revocation');
  console.log('vault');
  assert.equal((await receive()).vault,true);
  for (const {page} of [a,b]) {
    await page.getByRole('heading',{name:'链接已失效'}).waitFor();
    assert.equal(await page.locator('.reader-row, iframe, .reader-article').count(),0);
    assert.ok(!(await page.locator('body').innerText()).includes('Delivery'));
    await noWorkers(page);
  }
  assert.deepEqual(failures,[]);
  metric('public_live=2/2 native_background=1 idle_reads=0 revoked=2/2');
}
