// Create an isolated copy of a Vite build. Never modify the deployable dist.
// Run with node tests/console-render.mjs [dist], then serve the printed
// directory on loopback. Open the root at the desired viewport width.
// ?layout=0 skips all forced geometry reads. ?checks=1 runs extra rapid
// click/keyboard checks after capturing the timed samples.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.argv[2] ?? 'dist';
const out = mkdtempSync(join(tmpdir(), 'yuond-logs-'));
const page = readFileSync(join(source, 'index.html'), 'utf8');
if (!page.includes('<head>') || !page.includes('src="./assets/index-')) {
  throw new Error('Expected the console production build');
}
cpSync(join(source, 'assets'), join(out, 'assets'), { recursive: true });
writeFileSync(join(out, 'index.html'), page.replace('<head>', `<head>
  <meta http-equiv="Content-Security-Policy" content="connect-src 'self'; form-action 'none'">
  <script>(${measureLogs.toString()})();</script>`));
console.log(out);

function measureLogs() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
    window.stop();
    throw new Error('Use a loopback origin');
  }
  const search = new URLSearchParams(location.search);
  const forceLayout = search.get('layout') !== '0';
  location.hash = '/logs';
  const now = () => Math.round(performance.now());
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const requests = [];
  const longTasks = [];
  const results = [];
  const windows = [];
  function phase(stage, from, to) {
    if (to > from) windows.push({ stage, from, to });
  }
  // These are observed intervals, not JS stacks. Do not blame a single
  // stage for a task spanning boundaries or running outside measurements.
  function classify([start, duration]) {
    const end = start + duration;
    const overlaps = windows.filter(w => w.from < end && w.to > start);
    const contained = overlaps.find(w => start > w.from && end < w.to);
    return {
      start, duration,
      stage: contained?.stage ?? '不确定',
      overlaps: overlaps.map(w => [w.stage, Math.min(w.to, end) - Math.max(w.from, start)]),
    };
  }
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) longTasks.push([Math.round(e.startTime), Math.round(e.duration)]);
    }).observe({ type: 'longtask', buffered: true });
  }

  // Six accounts, 95 entries, six warnings. Use the same network delay for
  // both directions. Reject writes and unknown endpoints in the fixture.
  const accounts = Array.from({ length: 6 }, (_, i) => ({
    id: i + 1, enabled: true, name: '模拟主号 ' + (i + 1), email: 'test' + i + '@example.invalid',
  }));
  const logs = Array.from({ length: 95 }, (_, i) => ({
    id: 200 - i, level: i % 15 === 7 ? 'warn' : i % 29 === 20 ? 'error' : 'info',
    account_id: accounts[i % 6].id, request_id: 'preview-' + (21500 - i),
    created_at: new Date(Date.now() - i * 240000).toISOString(),
    source: ['imap', 'archive', 'events', 'idle'][i % 4],
    message: i % 15 === 7 ? '邮件同步正在重试' : '收件同步完成',
    attributes: { duration_ms: 22 + i },
  }));
  window.EventSource = class extends EventTarget {
    constructor() {
      super();
      this.timer = setTimeout(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        this.dispatchEvent(new MessageEvent('ready', { data: '{}' }));
      }, 50);
    }
    close() { clearTimeout(this.timer); }
  };
  window.fetch = async (input, options = {}) => {
    const url = new URL(input.url ?? input, location.href);
    if (url.origin !== location.origin || (options.method ?? input.method ?? 'GET') !== 'GET') {
      throw new Error('Read-only test');
    }
    const name = url.pathname.split('/').pop();
    const query = url.searchParams;
    const record = { name, start: now(), signal: options.signal };
    requests.push(record);
    const bucket = items => Response.json({ data: {
      items: items.slice(0, 50),
      pagination: { offset: 0, limit: 50, total: items.length, has_more: items.length > 50 },
    } });
    await delay(55);
    options.signal?.throwIfAborted();
    try {
      switch (name) {
        case 'session': return Response.json({ data: {
          admin: { id: 1, username: '模拟' }, csrf_token: 'fixture', expires_at: new Date(Date.now() + 3600000).toISOString(),
        } });
        case 'accounts': return bucket(accounts);
        case 'logs': return bucket(logs.filter(r => !query.get('level') || r.level === query.get('level')));
        case 'unread': return Response.json({ summary: {} });
        case 'vault': return Response.json({ items: [], total_vault_count: 0, account_vault_count: 0, account_counts: {} });
        case 'recent-arrivals': return Response.json({ server_ms: Date.now(), items: [], more: false });
        case 'clock': return Response.json({ server_ms: Date.now() });
        default: return new Response('', { status: 404 });
      }
    } finally { record.end = now(); }
  };

  function waitFor(test) {
    return new Promise((resolve, reject) => {
      if (test()) return resolve(now());
      const watcher = new MutationObserver(() => {
        if (!test()) return;
        watcher.disconnect();
        clearTimeout(timeout);
        resolve(now());
      });
      const timeout = setTimeout(() => {
        watcher.disconnect();
        reject(new Error('No matching rows within 10 seconds'));
      }, 10000);
      watcher.observe(document.body, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['aria-checked', 'aria-busy', 'inert'],
      });
    });
  }

  const body = () => document.querySelector('#logs-table-panel[aria-busy=false] tbody:not([inert])');
  const matches = n => body()?.querySelectorAll('tr.console-data-row').length === n;
  const levelButton = label => Array.from(document.querySelectorAll('[role=radio]'))
    .find(b => b.textContent.trim() === label);
  const readsSince = index => requests.slice(index).filter(r => r.name === 'logs');
  async function checkRapidSelection() {
    const all = levelButton('全部');
    const warn = levelButton('警告');
    const start = requests.length;
    all.click();
    if (readsSince(start).length) throw new Error('Active selection must not fetch');
    warn.click();
    warn.click();
    all.click();
    const key = (element, key) => element.dispatchEvent(new KeyboardEvent('keydown',
      { key, bubbles: true, cancelable: true }));
    key(all, 'ArrowRight');
    key(levelButton('错误'), 'Home');
    await delay(180);
    const reads = readsSince(start);
    if (reads.length !== 2 || reads.some(r => !r.signal?.aborted) ||
        !matches(50) || all.getAttribute('aria-checked') !== 'true' ||
        location.hash.includes('level=') || document.activeElement !== all) {
      throw new Error('Repeated or reversed selection leaked reads, URL, focus or stale rows');
    }
    // Only inspect geometry after the timed run. Wait for the browser's
    // resize delivery rather than assuming every frame lasts 16 ms.
    const nextPaint = () => new Promise(resolve => requestAnimationFrame(resolve));
    const plate = all.parentElement.querySelector('.op-seg-plate');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.hasAttribute('data-quiet');
    // A throttled tab can finish an animation between two frame samples.
    // Record actual starts only on these two elements, after timing is over.
    const durations = { plate: [], list: [] };
    const list = body();
    for (const [element, values] of [[plate, durations.plate], [list, durations.list]]) {
      const animate = element.animate;
      element.animate = function (...args) {
        const animation = animate.apply(this, args);
        values.push(animation.effect.getTiming().duration);
        return animation;
      };
    }
    try {
      for (const [button, count] of [[warn, 6], [all, 50]]) {
        button.click();
        await waitFor(() => matches(count) && button.getAttribute('aria-checked') === 'true');
        await nextPaint();
        await nextPaint();
        await Promise.all(plate.getAnimations().map(a => a.finished));
        const target = button.getBoundingClientRect();
        const box = plate.getBoundingClientRect();
        if (!box.width || Math.abs(target.left - box.left) > 1 || Math.abs(target.width - box.width) > 1)
          throw new Error('Selection plate missed the active button');
      }
    } finally {
      delete plate.animate;
      delete list.animate;
    }
    const expected = reduced ? { plate: [], list: [] } : { plate: [330, 330], list: [155, 155] };
    if (JSON.stringify(durations) !== JSON.stringify(expected))
      throw new Error('Unexpected filter motion ' + JSON.stringify(durations));
    return { rapid: 'PASS', alignment: 'PASS', reduced, durations };
  }

  async function run() {
    const first = await waitFor(() => matches(50));
    if (forceLayout) body().getBoundingClientRect();
    const initial = requests.find(r => r.name === 'logs');
    const session = requests.find(r => r.name === 'session');
    if (session?.end && initial?.end) {
      phase('会话返回至日志请求', session.end, initial.start);
      phase('首次请求等待', initial.start, initial.end);
      phase('首次响应至 DOM 提交', initial.end, first);
      if (forceLayout) phase('首次强制布局', first, now());
    }
    await delay(550);
    for (let i = 0; i < 20; ++i) {
      for (const [label, count] of [['警告', 6], ['全部', 50]]) {
        const button = levelButton(label);
        const index = requests.length;
        const start = now();
        button.click();
        const selected = waitFor(() => button.getAttribute('aria-checked') === 'true');
        const commit = await waitFor(() => matches(count) && button.getAttribute('aria-checked') === 'true');
        // Force layout for both builds. This is not a measurement of display refresh.
        if (forceLayout) body().getBoundingClientRect();
        const end = now();
        const [req] = readsSince(index);
        if (!req?.end || req.start < start) throw new Error('Missing logs request');
        phase(label + ' · 点击至请求', start, req.start);
        phase(label + ' · 请求等待', req.start, req.end);
        phase(label + ' · 响应至 DOM 提交', req.end, commit);
        if (forceLayout) phase(label + ' · 强制布局', commit, end);
        results.push({ label, selected: (await selected) - start, requestStart: req.start - start,
          fetch: req.end - req.start, commit: commit - req.end,
          totalCommit: commit - start, layout: forceLayout ? end - start : null });
        await delay(360);
        const reads = readsSince(index);
        if (reads.length !== 1) throw new Error(label + ' expected 1 logs read, got ' + reads.length);
      }
    }
    return Object.fromEntries(['警告', '全部'].map(label => {
      const rows = results.filter(row => row.label === label);
      const percentiles = key => {
        const values = rows.map(row => row[key]).sort((a, b) => a - b);
        return { p50: values[9], p95: values[18] };
      };
      return [label, { count: rows.length, selected: percentiles('selected'),
        requestStart: percentiles('requestStart'), fetch: percentiles('fetch'),
        commit: percentiles('commit'), totalCommit: percentiles('totalCommit'),
        layout: forceLayout ? percentiles('layout') : null }];
    }));
  }
  addEventListener('load', async () => {
    const report = document.createElement('pre');
    try {
      const summary = await run();
      const timed = longTasks.slice();
      const checks = search.get('checks') === '1' ? await checkRapidSelection() : undefined;
      report.textContent = JSON.stringify({ width: innerWidth, summary, longTasks: timed,
        forceLayout, longTaskPhases: timed.map(classify), checks }, null, 2);
      console.table(results);
    } catch (e) { report.textContent = String(e); }
    report.style.cssText = 'position:fixed;inset:0;z-index:99999;overflow:auto;background:white;color:black;padding:20px';
    document.body.appendChild(report);
  });
}
