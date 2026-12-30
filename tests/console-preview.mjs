// node tests/console-preview.mjs [dist] → serve the printed directory on loopback.
// Run at 320 / 390 / 1024 / 1512 / 1920 px, optionally with ?noimap,
// ?page=vault, ?page=account or ?page=island. Append &lateheader to defer table measurement.
// ?page=island&slowicon holds the icon module until the first successful copy.
// ?page=vault&short exercises a directory smaller than one render batch.
// ?page=island&burst tests delivery during clipboard verification and reading.
// ?page=vault&compact&timing isolates click-to-DOM timing from the layout
// assertions. Always run the normal geometry and interaction checks as well.
// Add &profile to record independent worker stalls and long animation frame attribution.
// ?page=vault&batch checks selection across progressively mounted batches.
// The list report includes wall-clock animation timings and rAF intervals.
// Full measurements are in output.dataset.metrics. Only synthetic mail is used.
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.argv[2] ?? 'dist';
const out = mkdtempSync(join(tmpdir(), 'yuond-preview-'));
const html = readFileSync(join(source, 'index.html'), 'utf8');
if (!html.includes('<meta charset="UTF-8" />') || !html.includes('src="./assets/index-')) throw Error('Expected a Vite production build');
cpSync(join(source, 'assets'), join(out, 'assets'), { recursive: true });
// Only the slow-icon fixture maps a module. Do not rewrite any production JS
// or its integrity metadata. The real exports stay behind a promise gate.
// Rollup can merge MorphIcon into a lazy shared dependency, whose filename
// then reflects another export. Locate the wrapper, not just the chunk name.
const scripts = readdirSync(join(out, 'assets')).filter(file => file.endsWith('.js'));
const icon = scripts.find(file => file.startsWith('MorphIcon-')) ?? scripts.find(file => {
  const js = readFileSync(join(out, 'assets', file), 'utf8');
  return js.includes('spring:') && js.includes('"snappy"') && js.includes('reducedMotion:');
});
if (icon) writeFileSync(join(out, 'held-icon.js'), `
  export * from './assets/${icon}?real';
  window.iconRequested = true;
  await window.holdIcon;
  window.iconReleased = true;
`);
writeFileSync(join(out, 'index.html'), html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none'">
  <script>(${checkPreview.toString()})(${JSON.stringify(icon)});</script>`));
console.log(out);

function checkPreview(icon) {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) throw Error('Use a loopback origin');
  const params = new URLSearchParams(location.search);
  const page = params.get('page');
  if (params.has('compact')) document.documentElement.dataset.listDensity = 'compact';
  const island = page === 'island';
  const slowIcon = island && params.has('slowicon');
  let releaseIcon;
  if (slowIcon && icon) {
    window.holdIcon = new Promise(resolve => { releaseIcon = resolve; });
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports: { ['./assets/' + icon]: './held-icon.js' } });
    document.head.appendChild(map);
  }
  const issues = [];
  window.addEventListener('error', e => { if (/ResizeObserver/.test(e.message)) issues.push(e.message); });
  let arrival, stream;
  const deliveries = [];
  let snapshots = 0;
  let written, verification;
  let writes = 0;
  let denyWrite = false;
  const otp = innerWidth < 360 ? 'AB123456' : '582174';
  if (island) Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => {
      writes++;
      if (denyWrite) throw new DOMException('Fixture clipboard denied', 'NotAllowedError');
      written = text;
    } },
  });
  const accountPage = page === 'account';
  const vault = page === 'vault';
  history.replaceState(null, '', slowIcon ? '#/forwarding' : accountPage ? '#/accounts/1' : vault ? '#/vault' : '#/aliases?filter=icloud');
  // Simulate a slow initial header observation without delaying the
  // preview's own measurements. Clicks must still use the full row.
  if (location.search.includes('lateheader')) {
    window.ResizeObserver = class extends ResizeObserver {
      observe(target, options) {
        if (target.tagName !== 'TH') super.observe(target, options);
      }
    };
  }
  const imap = !location.search.includes('noimap');
  const account = { id: 1, name: '个人主号', email: 'work@icloud.example', mailbox_type: 'icloud', enabled: true };
  const last = vault && params.has('short') ? 9 : 30;
  const items = Array.from({ length: last }, (_, i) => ({
    id: i + 1, account_id: 1, account_email: account.email, label: '设计稿评审', unread: [100, 99][i] ?? 0,
    address: 'atelier.' + i + '@relay.icloud.example', enabled: true, last_sync_status: 'ok',
    created_at: new Date(Date.UTC(2026, 11, 20, 6, 59 - i)).toISOString(),
    latest_received_at: new Date().toISOString(),
    ...(imap ? { imap_password: 'fixture', client_id: 'fixture', refresh_token: 'fixture' } : {}),
  }));
  const bucket = rows => ({ items: rows, pagination: { limit: 30, offset: 0, total: rows.length, has_more: false } });
  const ok = data => Response.json({ data });
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  window.EventSource = class extends EventTarget {
    constructor() { super(); stream = this; }
    close() { if (stream === this) stream = null; }
  };
  window.fetch = async (request, options) => {
    const url = new URL(request.url ?? request, location.href);
    if (url.origin !== location.origin || (options?.method ?? request.method ?? 'GET') !== 'GET') throw Error('Read only');
    switch (url.pathname.split('/').pop()) {
      case 'session': return ok({ admin: { id: 1, username: '模拟' }, csrf_token: 'demo', expires_at: new Date(Date.now() + 3600000).toISOString() });
      case '1': return ok({ account, aliases: items, account_vault_count: 0 });
      case 'accounts': return ok(bucket([account]));
      case 'domains': return Response.json({ domains: [], mail_host: 'mail.example' });
      case 'aliases': return ok({ ...bucket(items), counts: { all: 30, icloud: 30, custom: 0, unread: 2 } });
      case 'unread': return Response.json({ summary: Object.fromEntries(
        items.slice(0, 2).map(item => [item.address, { total: item.unread, unread: item.unread }])
      ) });
      case 'vault': {
        const rows = vault ? items.map(item => ({
          ...item, id: item.id + 100, alias_id: item.id, note: '团队日历', total: Math.max(1, item.unread), account_name: account.name,
        })) : [];
        return Response.json({ items: rows, total_vault_count: rows.length, account_vault_count: rows.length, account_counts: {} });
      }
      case 'recent-arrivals':
        if (island && !arrival) {
          setTimeout(() => {
            arrival = { alias_id: 1, account_id: 1, message_id: 8, address: items[0].address,
              is_vaulted: false, sender: 'Studio', subject: '登录', note: '项目协作', otp,
              archived_ms: Date.now(), received_ms: Date.now() };
            window.dispatchEvent(new Event('yuond:mail-updated'));
          }, 300);
        } else if (island && url.searchParams.has('message_id')) {
          await verification;
          await delay(100);
        }
        const exact = url.searchParams.has('message_id');
        if (!exact) snapshots++;
        return Response.json({ server_ms: Date.now(), items: arrival ? [...(exact ? [] : deliveries), arrival] : [], more: false });
      case 'clock': return Response.json({ server_ms: Date.now() });
      case 'messages': {
        const { id, address } = items.find(item => item.address === url.searchParams.get('address'));
        await delay(id === 1 ? 355 : 55);
        options?.signal?.throwIfAborted();
        return Response.json({ alias_id: id, address, total_count: 1, messages: [{
          id, subject: '预览 ' + id, from: 'Calendar', received_at: new Date().toISOString(), otp: id === 1 ? '123456' : '',
        }] });
      }
      default: return new Response('', { status: 404 });
    }
  };

  async function wait(test, label) {
    const end = performance.now() + 10000;
    while (!test()) {
      if (performance.now() > end) throw Error('Timeout ' + label);
      await delay(32);
    }
  }
  const select = selector => document.querySelector(selector);
  const button = n => select('#alias-preview-trigger-' + (vault ? n + 100 : n));
  async function revealAll(table) {
    for (let i = 0; !button(last); i++) {
      if (i >= last) throw Error('Pagination made no progress');
      const boundary = vault ? table.querySelector('[data-alias-reveal="vault"]') : button(10);
      if (!boundary) throw Error('Missing next batch marker');
      boundary.closest('tr').scrollIntoView({ block: 'center', behavior: 'instant' });
      await wait(() => button(last) || (vault && !boundary.hasAttribute('data-alias-reveal')), 'incremental rows');
    }
  }
  async function burstArrival() {
    const getCopy = () => select('.arrival-code-slot .op-code-copy');
    const more = () => select('.arrival-more-btn');
    await wait(() => getCopy() && stream, 'arrival stream');
    const copy = getCopy();
    const before = snapshots;
    function deliver(size, signals) {
      for (let i = 0; i < size; i++) {
        const id = 9 + deliveries.length;
        deliveries.unshift({ ...arrival, message_id: id, sender: 'Studio ' + id, subject: '批次 ' + id,
          archived_ms: Date.now(), received_ms: Date.now(), otp: '' });
      }
      const data = JSON.stringify({ addresses: [arrival.address] });
      for (let i = 0; i < signals; i++) stream.dispatchEvent(new MessageEvent('new_mail', { data }));
    }
    let finish;
    verification = new Promise(resolve => { finish = resolve; });
    copy.click();
    await wait(() => copy.getAttribute('aria-busy') === 'true', 'checking code');
    deliver(3, 1000);
    await wait(() => more()?.textContent === '+3', 'coalesced mail');
    if (snapshots !== before + 1 || getCopy() !== copy || writes) throw Error('Burst displaced the clipboard target');
    finish();
    await wait(() => copy.dataset.copied, 'verified clipboard');
    if (writes !== 1 || written !== otp || !copy.isConnected) throw Error('Copied a different code');
    more().click();
    await wait(() => select('.arrival-list .op-notice') && select('.arrival-list .op-code-copy'), 'mixed list');
    const first = select('.arrival-list .op-notice');
    const list = select('.arrival-list');
    if (list.scrollWidth > list.clientWidth + 1 || list.getBoundingClientRect().right > innerWidth + 1) throw Error('Panel overflow');
    deliver(1, 100);
    await wait(() => select('.arrival-update-btn'), 'new mail in panel');
    if (select('.arrival-list .op-notice') !== first) throw Error('Panel scrolled under pointer');
    select('.arrival-update-btn').click();
    await wait(() => select('.arrival-list .op-notice') !== first, 'frozen list refresh');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(() => more() && document.activeElement === more(), 'keyboard return');
    more().blur();
    more().dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
    await wait(() => select('.arrival-normal') && more()?.textContent === '+4', 'resumed newest mail');
    if (snapshots !== before + 2) throw Error('Duplicate summary request');
    return 'PASS island burst ' + innerWidth + 'px · 1,100 signals / 2 snapshots · frozen copy, expand, resume';
  }

  async function copyArrival() {
    const selector = '.arrival-code-slot .op-code-copy';
    if (slowIcon && !icon) throw Error('Missing lazy MorphIcon module');
    const path = () => select(selector + ' svg:not(.lucide) path')?.getAttribute('d');
    await wait(() => slowIcon ? window.iconRequested && select(selector + ' .lucide-check') : path(), 'code ready');
    const copy = select(selector);
    // Keep the island open even if focus-visible is off and rAF is throttled.
    copy.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    copy.focus();
    await delay(350);
    const row = copy.closest('.op-code-row');
    if (row.scrollWidth > row.clientWidth + 1 || copy.clientHeight < 44 ||
        copy.getBoundingClientRect().right > innerWidth || copy.scrollWidth > copy.clientWidth + 1) {
      throw Error('Island overflow or undersized target');
    }
    async function attempt() {
      let finish;
      verification = new Promise(resolve => { finish = resolve; });
      const before = writes;
      copy.click();
      await wait(() => copy.getAttribute('aria-busy') === 'true', 'copy verification');
      if (copy.dataset.copied || writes !== before) throw Error('Acknowledged before verification');
      finish();
      await wait(() => writes > before && !copy.hasAttribute('aria-busy'), 'clipboard response');
      if (writes !== before + 1) throw Error('Repeated clipboard write');
      if (denyWrite) {
        if (copy.dataset.copied || written || copy.querySelector('[role=status]').textContent) {
          throw Error('Clipboard denial reported success');
        }
      } else if (!copy.dataset.copied || written !== otp) throw Error('Missing copy feedback');
    }
    if (slowIcon) {
      await attempt();
      const fallback = copy.querySelector('.lucide-check');
      if (!fallback || !copy.querySelector('.lucide-copy')) throw Error('Missing fallback feedback');
      const transitions = getComputedStyle(fallback).transitionProperty;
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches &&
          !document.documentElement.hasAttribute('data-quiet') &&
          !transitions.includes('stroke-dashoffset')) throw Error('Missing check drawing transition');
      releaseIcon();
      await wait(() => window.iconReleased, 'release icon');
      await delay(50);
      if (copy.dataset.copied && !fallback.isConnected) throw Error('Icon changed during feedback');
      await wait(() => !copy.dataset.copied && path(), 'upgrade after reset');
      written = undefined;
    }
    denyWrite = true;
    await attempt();
    denyWrite = false;
    const initial = path();
    const paths = new Set([initial]);
    const observer = new MutationObserver(() => paths.add(path()));
    observer.observe(copy, { attributes: true, subtree: true, attributeFilter: ['d'] });
    let frame, count = 0, successFrames = 0;
    const sample = () => {
      if (copy.dataset.copied) successFrames++;
      count++;
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    try {
      await attempt();
      await wait(() => !copy.dataset.copied && path() === initial, 'reset');
    } finally {
      observer.disconnect();
      cancelAnimationFrame(frame);
    }
    // The browser can deliver only one rAF per second in the background.
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.hasAttribute('data-quiet');
    // Only count frames delivered while the success state is active. A tab
    // can get dozens during verification but none during the actual morph.
    if (!reduced && successFrames >= 4 && paths.size < 3) throw Error('Static copy icon');
    return 'PASS island ' + innerWidth + 'px · ' + (slowIcon ? 'fallback → ' : '') +
      'denied, retried, reset · paths ' + paths.size + ' · success frames ' + successFrames + '/' + count;
  }

  // Capture native launches, even if the browser only delivers one rAF during
  // an entire animation. A cancelled fold is not a completed timing sample.
  function measureFolds() {
    const launched = [];
    const intervals = [];
    const tasks = [];
    let previous, frame, clicked, observer;
    const start = performance.now();
    // An independent clock helps to identify stalls that also affect a worker.
    // This diagnostic is opt-in. It never controls the interaction sequence.
    let clock, loaf, workerUrl;
    const trace = [];
    if (params.has('profile')) {
      const code = 'let prev=Date.now();setInterval(()=>{const now=Date.now();' +
        'if(now-prev>=40)postMessage([prev,now-prev]);prev=now},10)';
      workerUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const epoch = Date.now();
      clock = new Worker(workerUrl);
      clock.onmessage = ({ data: [at, delay] }) => trace.push([at - epoch, delay, 'worker']);
      if (window.PerformanceObserver?.supportedEntryTypes.includes('long-animation-frame')) {
        loaf = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            const scripts = entry.scripts.filter(script => script.duration >= 12).map(script => [
              script.invoker, Math.round(script.duration), Math.round(script.forcedStyleAndLayoutDuration),
            ]);
            trace.push([Math.round(entry.startTime - start), Math.round(entry.duration), 'frame',
              entry.styleAndLayoutStart ? Math.round(entry.startTime + entry.duration - entry.styleAndLayoutStart) : 0,
              scripts]);
          }
        });
        loaf.observe({ type: 'long-animation-frame' });
      }
    }
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const motion = animate.apply(this, args);
      if (this.classList.contains('latest-preview-motion')) {
        const at = performance.now();
        const row = {
          kind: this.id.startsWith('closing-preview-') ? 'close' : 'open',
          id: this.id || this.closest('tr')?.id,
          duration: motion.effect.getTiming().duration, start: at - start,
          clickToStart: at - clicked,
        };
        launched.push(row);
        queueMicrotask(() => { row.timelineStart = motion.startTime; });
        motion.finished.then(() => {
          row.elapsed = performance.now() - at;
          row.clickToFinish = row.clickToStart + row.elapsed;
        }, () => { row.cancelled = true; });
      }
      return motion;
    };
    function sample(t) {
      if (previous !== undefined && t > previous) intervals.push(t - previous);
      previous = t;
      frame = requestAnimationFrame(sample);
    }
    frame = requestAnimationFrame(sample);
    if (window.PerformanceObserver?.supportedEntryTypes.includes('longtask')) {
      observer = new PerformanceObserver(list => tasks.push(...list.getEntries()));
      observer.observe({ type: 'longtask' });
    }
    return {
      click(...ids) {
        clicked = performance.now();
        for (const id of ids) button(id).click();
      },
      stop() {
        cancelAnimationFrame(frame);
        Element.prototype.animate = animate;
        clock?.terminate();
        if (workerUrl) URL.revokeObjectURL(workerUrl);
        loaf?.disconnect();
        if (observer) {
          tasks.push(...observer.takeRecords());
          observer.disconnect();
        }
        const sorted = intervals.slice().sort((a, b) => a - b);
        const percentile = p => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
        return {
          measuredMs: performance.now() - start, launched, trace,
          raf: { samples: sorted.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1) },
          longTasks: observer ? tasks.map(t => ({ start: t.startTime - start, duration: t.duration })) : null,
        };
      },
    };
  }

  let metrics, timeline;
  // A geometry assertion such as offsetLeft can itself flush the table.
  // Use real controls, but observe only mutations for this separate workload.
  // DOM commit latency is distinct from frame delivery and animation duration.
  async function timeSwitches(table) {
    const commits = [];
    const dispatch = [], starts = [];
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    await frame();
    await delay(0);
    timeline = measureFolds();
    for (let i = 0; i < 4; i++) {
      for (const id of [1, 2, 3, 3, 1, 3, 2, 2]) {
        const trigger = button(id);
        const opening = trigger.getAttribute('aria-expanded') !== 'true';
        const value = String(opening);
        await new Promise((resolve, reject) => {
          const observer = new MutationObserver(() => {
            if (trigger.getAttribute('aria-expanded') !== value) return;
            commits.push(performance.now() - start);
            observer.disconnect();
            clearTimeout(deadline);
            resolve();
          });
          const deadline = setTimeout(() => {
            observer.disconnect();
            reject(Error('Missing preview commit ' + id));
          }, 5000);
          observer.observe(trigger, { attributes: true, attributeFilter: ['aria-expanded'] });
          const start = performance.now();
          starts.push(start);
          timeline.click(id);
          dispatch.push(performance.now() - start);
        });
        const selected = table.querySelector('[data-alias-row][data-expanded]');
        if (opening ? selected !== trigger.closest('tr') : selected) throw Error('Wrong row on commit');
        await delay(opening ? 82 : 280);
      }
    }
    await wait(() => !table.querySelector('.aliases-r51-preview-cell'), 'final collapse');
    await frame();
    metrics = timeline.stop();
    // Distinguish time spent inside click() from work committed afterwards.
    metrics.commits = commits;
    metrics.dispatch = dispatch;
    if (params.has('profile')) {
      const base = performance.now() - metrics.measuredMs;
      commits.forEach((duration, i) => {
        if (duration > 25) metrics.trace.push([Math.round(starts[i] - base), Math.round(duration), 'commit', i, Math.round(dispatch[i])]);
      });
    }
    metrics.rows = table.querySelectorAll('[data-alias-row]').length;
    if (issues.length) throw Error(issues.join(', '));
    const ordered = commits.slice().sort((a, b) => a - b);
    const percentile = n => ordered[Math.ceil(n * ordered.length) - 1].toFixed(1);
    return 'PASS ' + innerWidth + 'px · ' + commits.length + ' DOM commits · p50/p95/max ' +
      [percentile(.5), percentile(.95), percentile(1)].join('/') + 'ms';
  }

  async function run() {
    if (island) return params.has('burst') ? burstArrival() : copyArrival();
    await wait(() => button(3), 'list');
    await document.fonts.ready;
    await delay(400);
    const table = button(1).closest('table');
    if (document.characterSet !== 'UTF-8' || document.body.textContent.includes('\uFFFD')) throw Error('Encoding');
    if (!vault && table.hasAttribute('data-imap') !== imap) throw Error('IMAP fixture');
    if (params.has('timing')) return timeSwitches(table);
    if (vault && params.has('batch')) {
      const toggle = Array.from(document.querySelectorAll('.vault-page [aria-label="全选"]'))
        .find(control => control.getClientRects().length);
      const count = () => table.querySelectorAll('[data-alias-row]').length;
      const mounted = count();
      toggle.click();
      await wait(() => select('.mail-batch-bar__info')?.textContent === '已选 ' + last + ' 个', 'select all');
      await revealAll(table);
      if (table.querySelectorAll('[data-alias-row][data-state="selected"]').length !== last) {
        throw Error('New batch lost selection');
      }
      toggle.click();
      await wait(() => !select('.mail-batch-bar') && !table.querySelector('[data-state="selected"]'), 'clear all');
      if (issues.length) throw Error(issues.join(', '));
      return 'PASS ' + innerWidth + 'px · selected and cleared ' + last + ' · initially mounted ' + mounted;
    }
    const row = n => button(n).closest('tr');
    const unread = n => row(n).querySelector('.op-unread-pill')?.textContent.trim();
    if (unread(1) !== '99+ 封未读' || unread(2) !== '99 封未读' || unread(3)) throw Error('Unread badge threshold');
    for (const n of [1, 2]) {
      const style = getComputedStyle(row(n));
      if (style.backgroundImage !== 'none' || style.backgroundColor !== getComputedStyle(row(3)).backgroundColor) {
        throw Error('Unread state painted a static row fill');
      }
    }
    const headers = Array.from(table.querySelectorAll('thead th')).filter(el => el.offsetWidth);
    const geometry = () => headers.map(el => [el.offsetLeft, el.offsetWidth]);
    const initial = geometry();
    function checkAlignment(mailbox) {
      if (!vault || !headers.length) return;
      const bounds = cell => cell.getBoundingClientRect();
      const cells = Array.from(mailbox.cells).filter(cell => cell.offsetWidth);
      if (cells.length !== headers.length) throw Error('Header and mailbox column count');
      cells.forEach((cell, index) => {
        const expected = bounds(headers[index]), actual = bounds(cell);
        if (Math.abs(expected.left - actual.left) > 1 || Math.abs(expected.right - actual.right) > 1) {
          throw Error('Misaligned vault column ' + index + ' at ' + innerWidth + 'px');
        }
      });
    }
    if (!vault && !accountPage && matchMedia('(min-width: 768px)').matches) {
      for (const column of ['account', 'status', 'address', 'actions']) {
        if (!headers.some(el => el.classList.contains('mail-col-' + column))) throw Error('Missing ' + column);
      }
    }
    if (!vault && !accountPage && headers.length && table.offsetWidth >= 1150 &&
        table.querySelector('th.mail-col-address').offsetWidth < 300) throw Error('Address column crowded');
    function check(stage) {
      if (JSON.stringify(initial) !== JSON.stringify(geometry())) throw Error('Columns moved on ' + stage);
      for (const cell of table.querySelectorAll('.aliases-r51-preview-cell')) {
        if (headers.length && cell.colSpan !== headers.length) throw Error('Hidden columns on ' + stage);
      }
      if (table.parentElement.scrollWidth > table.parentElement.clientWidth + 1) throw Error('Horizontal overflow');
    }
    // Model a partial paint where a skipped row contributes the full DOM
    // column count. Header bounds must still match the normal visible rows.
    if (headers.length) {
      const extra = table.tBodies[0].insertRow();
      extra.insertCell().colSpan = table.tHead.rows[0].cells.length;
      check('full-span placeholder');
      extra.remove();
    }
    button(1).closest('tr').scrollIntoView({ block: 'center', behavior: 'instant' });
    const hover = table.parentElement.querySelector(':scope > .list-hover-pill');
    if (!hover) throw Error('Missing shared hover feedback');
    const enter = (n, pointerType) => button(n).dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType }));
    enter(2, 'mouse');
    await wait(() => !hover.hidden, 'hover started');
    enter(1, 'mouse');
    await wait(() => Math.abs(hover.getBoundingClientRect().top - button(1).closest('tr').getBoundingClientRect().top) < 1.5, 'hover aligned');
    timeline = measureFolds();
    timeline.click(1);
    await wait(() => select('.latest-preview-motion'), 'first frame');
    check('first frame');
    await wait(() => select('.latest-mail-otp'), 'delayed code');
    await wait(() => {
      const fold = select('.latest-preview-motion');
      return fold && fold.clientHeight >= fold.scrollHeight - 1 && fold.clientHeight > 0;
    }, 'unclipped content');
    // A clipped height rounded to a full pixel can precede animation.finished.
    await wait(() => !select('.latest-preview-motion').getAnimations()
      .some(animation => animation.playState === 'running'), 'first animation complete');
    check('open');
    const panelStyle = getComputedStyle(select('.latest-mail-preview'));
    if (parseFloat(panelStyle.borderTopLeftRadius) < 8 || parseFloat(panelStyle.marginBlockStart) < 2) {
      throw Error('Missing preview corners or inset');
    }
    const active = button(1).closest('tr');
    const highlight = active.querySelector('.inbox-message-active-bg');
    enter(1, 'mouse');
    if (!hover.hidden) throw Error('Stacked hover and expanded highlights');
    enter(2, 'mouse');
    if (hover.hidden) throw Error('Cannot hover a different row while expanded');
    enter(2, 'touch');
    if (!hover.hidden) throw Error('Mouse feedback persisted after touch');
    if (parseFloat(getComputedStyle(select('.latest-mail-preview')).paddingBlockStart) < (document.documentElement.dataset.listDensity === 'compact' ? 5 : 8)) {
      throw Error('Preview has insufficient vertical spacing');
    }
    if (!highlight || Math.abs(highlight.offsetWidth - active.offsetWidth) > 2 ||
        Math.abs(highlight.offsetHeight - active.offsetHeight) > 2) throw Error('Active background clipped');
    const otp = select('.latest-mail-otp');
    if (select('.latest-preview-motion').clientHeight > button(1).closest('tr').offsetHeight + 1) {
      throw Error('Code preview taller than mailbox ' + select('.latest-preview-motion').clientHeight + '/' + button(1).closest('tr').offsetHeight);
    }
    if (otp.querySelector('code')?.textContent !== '123456' ||
        otp.querySelector('.latest-mail-otp-action')?.textContent !== '复制') throw Error('Missing copy action');
    function checkSelection(id) {
      const activeRows = table.querySelectorAll('tr[id^="latest-preview-"]');
      if (activeRows.length !== (id ? 1 : 0) ||
          (id && (activeRows[0].id !== 'latest-preview-' + id ||
            button(id).getAttribute('aria-expanded') !== 'true'))) throw Error('Wrong active preview ' + id);
      const stale = table.querySelector('[id^="closing-preview-"] :is(button,code,.latest-mail-info)');
      if (stale || (id !== 1 && select('.latest-mail-otp'))) throw Error('Retained departing mail or action');
      const subject = select('.latest-mail-subject');
      if (subject && subject.textContent !== '预览 ' + id) throw Error('Wrong preview subject');
    }
    // No timers between clicks. All state updaters can run before one commit.
    for (const ids of [[2, 1], [1, 1]]) {
      timeline.click(...ids);
      await delay(0);
      checkSelection(1);
      if (select('[id^="closing-preview-"]') || !select('.latest-mail-otp')) throw Error('Batch left a ghost row');
    }
    for (const id of [2, 3, 3, 3]) {
      timeline.click(id);
      await delay(80);
      check('switch ' + id);
    }
    await wait(() => select('.latest-mail-subject')?.textContent === '预览 3' && !select('[id^="closing-preview-"]'), 'switch');
    if (select('.latest-mail-otp')) throw Error('Stale OTP');
    await wait(() => select('.latest-preview-motion')?.clientHeight >= 39, 'open after switch');
    if (select('.latest-preview-motion').clientHeight > button(3).closest('tr').offsetHeight + 1) {
      throw Error('Preview taller than mailbox ' + select('.latest-preview-motion').clientHeight + '/' + button(3).closest('tr').offsetHeight);
    }
    checkSelection(3);
    timeline.click(3);
    await delay(40);
    check('closing');
    checkSelection(null);
    await wait(() => !select('.aliases-r51-preview-cell'), 'collapse');
    check('closed');
    timeline.click(2, 2);
    await delay(0);
    checkSelection(null);
    for (const [id, expected] of [[1, 1], [1, null], [1, 1], [2, 2], [3, 3], [2, 2]]) {
      timeline.click(id);
      await delay(24);
      checkSelection(expected);
    }
    await wait(() => select('.latest-mail-subject')?.textContent === '预览 2' &&
      !select('[id^="closing-preview-"]') && select('.latest-preview-motion')?.clientHeight >= 39, 'rapid reversal');
    checkSelection(2);
    check('rapid reversal');
    timeline.click(2);
    await wait(() => !select('.aliases-r51-preview-cell'), 'rapid collapse');
    metrics = timeline.stop();
    metrics.rows = table.querySelectorAll('[data-alias-row]').length;
    checkAlignment(row(1));
    // If a switch mounts both folds, their native timelines must coincide.
    for (const row of metrics.launched) {
      if (row.kind !== 'close') continue;
      const partner = metrics.launched.find(other => other.kind === 'open' &&
        Math.abs((other.start - other.clickToStart) - (row.start - row.clickToStart)) < .01);
      if (partner && partner.timelineStart !== row.timelineStart) throw Error('Fold timelines differ');
    }
    check('closed after reversal');
    if (table.parentElement.style.maxHeight) throw Error('Scrollport remained locked');
    // A preview opened at the bottom must scroll into view as it grows.
    await revealAll(table);
    button(last).closest('tr').scrollIntoView({ block: 'end', behavior: 'instant' });
    const paint = () => new Promise(resolve => requestAnimationFrame(resolve));
    await paint();
    await paint();
    button(last).click();
    await wait(() => select('.latest-mail-subject')?.textContent === '预览 ' + last, 'last row');
    await wait(() => {
      const fold = select('.latest-preview-motion');
      return fold && fold.clientHeight >= fold.scrollHeight - 1 && fold.clientHeight > 0;
    }, 'last row expansion');
    await paint();
    await paint();
    checkAlignment(row(last));
    const end = select('.latest-mail-preview').getBoundingClientRect().bottom;
    const bottom = Math.min(innerHeight, select('.op-table-footer')?.getBoundingClientRect().top ?? Infinity,
      table.parentElement.getBoundingClientRect().bottom);
    if (end > bottom + 1) throw Error('Preview below viewport by ' + Math.ceil(end - bottom));
    button(last).click();
    await wait(() => !select('.aliases-r51-preview-cell'), 'last collapse');
    if (issues.length) throw Error(issues.join(', '));
    const layout = headers.length ? headers.length + ' columns' : 'cards';
    return 'PASS ' + (page || 'aliases') + ' ' + innerWidth + 'px · ' + layout + ' · IMAP ' + imap;
  }
  function report(result) {
    if (!metrics && timeline) metrics = timeline.stop();
    const output = document.createElement('output');
    output.style.cssText = 'position:fixed;inset:0 auto auto 0;background:white;color:black;z-index:9999';
    if (metrics) {
      output.dataset.metrics = JSON.stringify(metrics);
      const elapsed = kind => {
        const row = metrics.launched.find(r => r.kind === kind && r.elapsed != null);
        return row ? Math.round(row.elapsed) + 'ms' : 'n/a';
      };
      const { samples, p50, p95 } = metrics.raf;
      const raf = samples ? p50.toFixed(1) + '/' + p95.toFixed(1) + 'ms' : 'n/a';
      result += ' · open/close ' + elapsed('open') + '/' + elapsed('close') +
        ' · rAF p50/p95 ' + raf + ' (n=' + samples + ') · long tasks ' + (metrics.longTasks?.length ?? 'n/a');
    }
    output.textContent = result;
    if (document.body) document.body.append(output);
    else document.addEventListener('DOMContentLoaded', () => document.body.append(output), { once: true });
  }
  run().then(report, error => report('FAIL ' + error.message));
}
