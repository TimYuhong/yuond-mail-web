// Run with node --test tests/v72-mail-properties.test.mjs. Seeded tests use
// the real React components and TypeScript modules, with no network or browser.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { previewRouter } from '../scripts/console-preview-worker.mjs';

const require = createRequire(import.meta.url);
async function loadUI(effects = false) {
  const temp = mkdtempSync('node_modules/.yuond-property-');
  try {
    const outfile = join(temp, effects ? 'effects.cjs' : 'viewer.mjs');
    await build({
      stdin: {
        resolveDir: process.cwd(), loader: 'tsx', contents: effects ? `
          export { useRecentFeed } from './src/context/useRecentFeed';
          export { api, ApiError } from './src/lib/api';
          export { parsePushedArrival, mergePartialArrivals } from './src/lib/recentCodes';
          export { parseArrivalTrace, arrivalTraceReport } from './src/lib/arrivalTrace';
          export { resetDeliveryTiming, reportIslandVisible } from './src/lib/deliveryTiming';
          export { clearPerfQueue, recordArrivalTrace } from './src/lib/perf';
          export { fetchPerformance } from './src/lib/perfSnapshot';
          export { SlidingSegments } from './src/components/SlidingSegments';
          export { MailCode } from './src/components/MailCode';
          export { useHoverPill } from './src/components/HoverPill';
          export { useTableSpan } from './src/hooks/useTableSpan';` : `
          import { renderToStaticMarkup } from 'react-dom/server';
          import { MemoryRouter } from 'react-router-dom';
          import { TooltipProvider } from './src/components/ui/tooltip';
          export const render = (Component, props) => renderToStaticMarkup(
            <MemoryRouter><TooltipProvider><Component {...props} /></TooltipProvider></MemoryRouter>);
          export * from './src/components/MailboxActions';
          export { ConsoleStats } from './src/components/ConsoleStats';
          export { ImapCopyButton } from './src/components/ImapCopyButton';
          export { InboxReader } from './src/components/InboxReader';
          export { api, normalizeAliasCount } from './src/lib/api';
          export * from './src/lib/format';
          export * from './src/lib/vaultUnread';
          export * from './src/lib/latestPreview';
          export * from './src/lib/mailPreview';
          export * from './src/lib/mailCache';
          export * from './src/lib/mailEvents';
          export * from './src/lib/notificationHistory';
          export * from './src/lib/lazyStyles';
          export * from './src/lib/routeRecovery';`,
      },
      outfile, jsx: 'automatic', bundle: true, platform: 'node', format: effects ? 'cjs' : 'esm', packages: 'external',
      define: { 'import.meta.env': '{}' }, loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
    });
    return effects ? require(join(process.cwd(), outfile)) : await import(pathToFileURL(outfile));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
const ui = await loadUI();
const { render } = ui;

// A separate deterministic stream per test avoids dependence on test order.
function random(seed) {
  return n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
}
const noop = () => {};
const mail = id => ({ id, address: 'box' + id + '@example.test', alias_id: id + 200,
  subject: '主题 ' + id, received_at: '2026-12-30 12:00:00', otp: String(100000 + id),
  from: 'test@example.test', text: '正文 ' + id, unread: true, attachments: [] });

test('P01 · module paths never serve HTML and interrupted imports can start fresh', async () => {
  const pick = random(1);
  for (let i = 0; i < 96; i++) {
    const type = pick(2) ? 'js' : 'css';
    const path = '/assets/page-' + i + '.' + type;
    const mime = type === 'js' ? 'text/javascript' : 'text/css';
    const worker = previewRouter('<html>入口</html>', { [path]: [mime, '文件' + i, false] });
    const request = name => worker.fetch(new Request('https://preview.invalid' + name + '?v=' + pick(9999)));
    const missing = request('/stale' + path);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), '');
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.equal(request(path).headers.get('content-type'), mime);
    assert.equal(await request(path).text(), '文件' + i);
    let calls = 0;
    const failure = new TypeError('Failed to fetch dynamically imported module: ' + path);
    assert.ok(ui.isAssetFailure(failure));
    const load = ui.sharedImport(async () => { if (++calls === 1) throw failure; return i; });
    const rejected = await Promise.allSettled(Array.from({ length: 1 + pick(32) }, load));
    assert.ok(rejected.every(r => r.reason === failure));
    assert.equal(calls, 1);
    assert.equal(await load(), i);
    assert.equal(await load(), i);
    assert.equal(calls, 2);
  }
});

test('P02 · generated address lengths, exact totals, capped unread and linked selection', () => {
  const pick = random(2);
  for (let i = 0; i < 32; i++) {
    const count = [0, 1, 98, 99, 100, 101][i] ?? pick(100000);
    const address = 'a'.repeat(1 + pick(64)) + '+tag@department.example';
    const cell = render(ui.EmailAddressCell, { address, unread: count, onCopy: noop });
    assert.ok(cell.includes('aria-label="' + address + '"'));
    assert.equal(cell.includes('title="' + count + ' 封未读"'), count > 0);
    assert.equal(cell.includes('99+ 封未读'), count > 99);
    const selected = pick(4);
    const opts = ['全部', '有未读', '自建域名', 'iCloud'].map((label, n) => ({ value: String(n), label, count: count + n }));
    const tabs = render(ui.ConsoleStats, { label: '筛选', controls: 'table', value: String(selected), options: opts, onChange: noop, unit: '' });
    assert.ok(tabs.includes('data-sliding-segments'));
    const radios = tabs.match(/<button\b[^>]+role="radio"[^>]*>/g);
    assert.equal(radios.length, opts.length);
    radios.forEach((tag, n) => {
      assert.ok(tag.includes('aria-label="' + opts[n].label + ' ' + opts[n].count + '"'));
      assert.ok(tag.includes('aria-checked="' + (selected === n) + '"'));
      assert.ok(tag.toLowerCase().includes('tabindex="' + (selected === n ? 0 : -1) + '"'));
    });
    for (const expanded of [true, false]) {
      const trigger = render(ui.MailboxPreviewButton, { rowId: i, aliasId: i + 500, expanded, onToggle: noop });
      assert.ok(trigger.includes('id="alias-preview-trigger-' + i + '"'));
      assert.equal(trigger.includes('aria-controls="latest-preview-' + (i + 500) + '"'), expanded);
      assert.ok(trigger.includes('aria-expanded="' + expanded + '"'));
    }
  }
});

test('P03 · read pane mode, sender, isolated copy status and plain-text fallback', () => {
  for (const embedded of [true, false]) for (const viewMode of ['html', 'text']) {
    for (const has_html of [true, false]) for (const html of ['', '<p>网页</p>']) for (const success of [true, false]) {
      const detail = { ...mail(17), has_html, subject: '邮件 <img src=x>', text: '纯文本 <x>' };
      const tag = render(ui.InboxReader, { address: detail.address, detail, html, embedded, viewMode,
        htmlPending: false, onDelete: noop, onViewMode: noop, copiedKey: 'detail:' + detail.address + ':' + (success ? 17 : 16) });
      const available = has_html && !!html;
      assert.equal(tag.includes('title="邮件网页正文"'), available);
      assert.equal(tag.includes('data-sliding-segments'), available);
      assert.equal(tag.includes('纯文本 &lt;x&gt;'), !(available && viewMode === 'html'));
      assert.ok(!tag.includes('<img src=x>') && !tag.includes('allow-scripts'));
      assert.equal(tag.includes('已复制'), !embedded && success);
      assert.equal(tag.includes('data-copy-state="idle"'), embedded);
      assert.ok(tag.includes('复制验证码 ' + detail.otp));
    }
  }
});

test('P04 · IMAP credentials are all-or-nothing and never printed by the shortcut', () => {
  const fields = ['address', 'imap_password', 'client_id', 'refresh_token'];
  for (let mask = 0; mask < 16; mask++) {
    const item = Object.fromEntries(fields.map((k, bit) => [k, mask & (1 << bit) ? 'secret-' + k : '']));
    const html = render(ui.ImapCopyButton, { item });
    assert.equal(html.includes('复制 IMAP 凭证'), mask === 15);
    assert.ok(!html.includes('secret-'));
    if (mask === 15) assert.deepEqual(ui.formatImapExportLine(item).split('----'), Object.values(item));
  }
});

test('P05 · vault duplicates, unknown totals, legacy accounts and relay identity', () => {
  const pick = random(5);
  for (let i = 0; i < 256; i++) {
    const items = Array.from({ length: 1 + pick(80) }, (_, j) => ({ alias_id: j + 1, account_id: 1 + pick(4), unread: pick(150) }));
    const x = items[pick(items.length)];
    const duplicated = [...items, { ...x }];
    const summary = ui.summarizeVaultUnread(duplicated, items.length);
    assert.equal(summary.mails, items.reduce((n, row) => n + row.unread, 0));
    assert.equal(summary.mailboxes, items.filter(row => row.unread > 0).length);
    assert.equal(ui.summarizeVaultUnread([...items, { ...x, account_id: x.account_id + 1 }]), null);
    assert.equal(ui.normalizeAliasCount(String(summary.mails)), summary.mails);
    for (const bad of [null, undefined, '', 'bad', -i - 1, i + 0.5]) assert.equal(ui.normalizeAliasCount(bad), null);
    const host = 'mx' + i + '.example';
    assert.equal(ui.isCustomAccount({ email: 'custom@' + host }), true);
    assert.equal(ui.formatAccountDisplay({ email: 'custom@' + host }), '@' + host);
    assert.equal(ui.usesLocalRelay({ imap_host: ' ' + host }, host.toUpperCase()), true);
    assert.equal(ui.usesLocalRelay({ imap_host: host }, ''), false);
  }
});

test('P06 · latest preview cache invalidation is scoped to address, alias and session', async t => {
  const pick = random(6);
  t.after(ui.resetLatestSession);
  for (let i = 0; i < 64; i++) {
    const m = mail(i + 1), other = mail(i + 100);
    const key = ' ' + m.address.toUpperCase() + ' ';
    const total = pick(1000);
    t.mock.method(ui.api, 'listMessages', async address => {
      const row = address === m.address ? m : other;
      return { ...row, messages: [row], total_count: total };
    });
    await ui.fetchLatest(key, m.alias_id, i);
    await ui.fetchLatest(other.address, other.alias_id, i);
    ui.api.listMessages.mock.restore();
    assert.equal(ui.peekLatest(m.address, m.alias_id, i).id, m.id);
    assert.equal(ui.peekLatest(key, m.alias_id + 1, i), null);
    assert.equal(ui.peekLatest(key, m.alias_id, i + 1), null);
    const rev = ui.suspendVaultLatest(new Set([m.address]));
    assert.equal(ui.peekLatest(key, m.alias_id, i), null);
    const same = Boolean(pick(2));
    ui.confirmVaultLatest(m.address, m.alias_id, i, total, ui.parseServerTimestampMs(m.received_at), same, rev);
    assert.equal(Boolean(ui.peekLatest(key, m.alias_id, i)), same);
    ui.invalidateLatest(key);
    assert.equal(ui.peekLatest(key, m.alias_id, i), null);
    assert.equal(ui.peekLatest(other.address, other.alias_id, i).id, other.id);
    ui.resetLatestSession();
    assert.equal(ui.peekLatest(other.address, other.alias_id, i), null);
  }
  // A lookup detached by a delivery may resolve for its own caller but must
  // never overwrite the later request's cached result.
  for (const staleFirst of [true, false]) {
    const m = mail(1);
    const pending = [];
    t.mock.method(ui.api, 'listMessages', () => new Promise(resolve => pending.push(id =>
      resolve({ ...m, messages: [mail(id)], total_count: id }))));
    const a = ui.fetchLatest(m.address, m.alias_id, 1);
    ui.invalidateLatest(m.address);
    const b = ui.fetchLatest(m.address, m.alias_id, 1);
    assert.equal(pending.length, 2);
    for (const i of staleFirst ? [0, 1] : [1, 0]) {
      pending[i](i + 1);
      assert.equal((await [a, b][i]).id, i + 1);
    }
    assert.equal(ui.peekLatest(m.address, m.alias_id, 1).id, 2);
    ui.api.listMessages.mock.restore();
    ui.resetLatestSession();
  }
});

test('P07 · cancellation never resurrects old content or evicts a sibling recipient', async () => {
  const pick = random(7);
  for (let i = 0; i < 96; i++) {
    const cache = new ui.MailContentCache();
    const m = mail(i + 1), sibling = mail(i + 100);
    const value = { detail: m, html: '', htmlResolved: true };
    const epoch = cache.getSessionEpoch();
    cache.set(sibling.address, m.id, { ...value, detail: { ...sibling, id: m.id } });
    let finish, calls = 0;
    const fetch = () => new Promise(resolve => { calls++; finish = resolve; });
    const users = Array.from({ length: 1 + pick(12) }, () => new AbortController());
    const work = users.map(({ signal }, j) => cache.load(j % 2 ? m.address : ' ' + m.address.toUpperCase(), m.id, fetch, { signal }));
    const results = Promise.allSettled(work);
    await Promise.resolve();
    assert.equal(calls, 1);
    for (const user of users) if (pick(2)) user.abort();
    const reset = pick(4);
    if (reset === 1) cache.invalidateAddress(m.address);
    if (reset === 2) cache.invalidateMessage(m.address, m.id);
    if (reset === 3) cache.clearAll();
    finish(value);
    const settled = await results;
    settled.forEach((entry, j) => {
      const active = reset === 0 && !users[j].signal.aborted;
      assert.equal(entry.status === 'fulfilled', active);
      if (!active) assert.equal(entry.reason.name, 'AbortError');
    });
    assert.equal(cache.has(m.address, m.id), settled.some(s => s.status === 'fulfilled'));
    assert.equal(cache.has(sibling.address, m.id), reset !== 3);
    if (reset === 3) assert.equal(cache.set(m.address, m.id, value, epoch), false);
    assert.equal(cache.getStats().inFlight, 0);
  }
});

test('P08 · overlapping historical pages + live messages never replay a deleted ID', () => {
  const pick = random(8);
  for (let i = 0; i < 150; i++) {
    const base = Array.from({ length: 1 + pick(24) }, (_, j) => mail(j + 1));
    const live = Array.from({ length: 1 + pick(50) }, () => mail(1 + pick(45)));
    const deleted = new Set(live.filter(() => !pick(3)).map(m => m.id));
    const { items, extraCount } = ui.mergePageOneWithLivePushes(base, base.length, live, deleted);
    const expected = new Set([...base, ...live].map(m => m.id).filter(id => !deleted.has(id)));
    assert.deepEqual(new Set(items.map(m => m.id)), expected);
    assert.equal(items.length, expected.size);
    assert.equal(extraCount, [...expected].filter(id => id > base.length).length);
    assert.deepEqual(ui.appendMailPage(items, [...items].reverse()), items);
    assert.equal(ui.matchesMailboxAddress(['  ' + base[0].address.toUpperCase()], base[0].address), true);
  }
});

test('P09 · preview always targets the exact delivery and never falls back to a read', async t => {
  const m = mail(7);
  let reply;
  t.mock.method(ui.api, 'getMessageDetail', async (id, address, options) => {
    assert.ok(options.preview && options.signal instanceof AbortSignal);
    assert.equal(id, m.id);
    assert.equal(address, m.address);
    return reply;
  });
  const load = () => ui.fetchPreviewContent(m.address, m.id, new AbortController().signal, m.alias_id);
  for (const bad of [{ id: 8 }, { address: mail(8).address }, { alias_id: 9 }]) {
    reply = { ...m, ...bad };
    await assert.rejects(load(), /不匹配/);
  }
  for (const html of [null, undefined, '', '   ', '<p>验证码</p>']) {
    reply = { ...m, has_html: true, html };
    const value = await load();
    assert.equal(value.htmlResolved, true);
    assert.equal(value.html, html?.trim() || '');
  }
  assert.equal(ui.api.getMessageDetail.mock.callCount(), 8);
});

test('P10 · island bursts pin exactly one delivery and keep plaintext OTP out of pending state', () => {
  const pick = random(10);
  for (let pass = 0; pass < 70; pass++) {
    const event = i => ({ ...mail(i), id: '1:' + i, messageId: i, expiresAt: 5000, otp: 'SECRET' + i });
    const first = event(1);
    let state = ui.advanceArrival(null, [first], first);
    const last = 2 + pick(80);
    for (let i = 2; i <= last; i++) {
      const next = event(i);
      state = ui.advanceArrival(state, [next], next, { freezeArrival: true, partial: true });
      assert.equal(state.id, first.id);
      assert.equal(state.queued.id, next.id);
      assert.equal(state.count, i);
      assert.ok(!JSON.stringify(state).includes('SECRET'));
    }
    assert.equal(ui.resumeArrival(state, 4999).id, event(last).id);
    assert.equal(ui.resumeArrival(state, 5000).id, first.id);
    assert.equal(ui.advanceArrival(state, []), null);
  }
});

function globals(t) {
  return (name, value) => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => saved ? Object.defineProperty(globalThis, name, saved) : delete globalThis[name]);
  };
}

test('P11 · repeated copy attempts report the actual outcome and leave no hidden code', async t => {
  const fixture = globals(t);
  let modern, legacy, copied;
  const nodes = new Set();
  fixture('window', { isSecureContext: true });
  fixture('navigator', { clipboard: { async writeText(text) {
    if (!modern) throw new Error('Permission denied');
    copied = text;
  } } });
  fixture('document', {
    createElement: () => ({ style: {}, select() { if (legacy === 'select') throw new Error('Not selectable'); } }),
    body: { appendChild: el => nodes.add(el), removeChild: el => nodes.delete(el) },
    execCommand: () => {
      if (legacy === 'throw') throw new Error('Unsupported');
      if (legacy === 'ok') copied = [...nodes][0].value;
      return legacy === 'ok';
    },
  });
  for (modern of [false, true]) for (legacy of ['ok', 'denied', 'throw', 'select']) {
    for (const text of ['123456', '123456', 'abcdef', '']) {
      copied = undefined;
      const success = !!text && (modern || legacy === 'ok');
      assert.equal(await ui.copyText(text), success);
      assert.equal(copied, success ? text : undefined);
      assert.equal(nodes.size, 0, 'remaining textarea after ' + legacy);
    }
  }
});

// Run actual component closures against explicit frame/clock/clipboard inputs.
// This exercises their state machines, not a browser's React lifecycle or CSS.
const effects = await loadUI(true);
function hooks(t) {
  const react = require('react');
  const fx = { refs: [], index: 0, draw(fn, props) { this.index = 0; return fn(props); } };
  t.mock.method(react, 'useRef', init => fx.refs[fx.index++] ??= { current: init });
  t.mock.method(react, 'useState', init => [fx.value ?? init, value => { fx.value = value; }]);
  t.mock.method(react, 'useLayoutEffect', callback => { fx.effect = callback; });
  t.mock.method(react, 'useSyncExternalStore', () => fx.reduced);
  t.mock.method(react, 'useCallback', fn => fn);
  return fx;
}

test('P12 · sliding plate uses local bounds, reveals selection and respects reduced motion', t => {
  const pick = random(12), fixture = globals(t), fx = hooks(t);
  let active, frames, observe;
  fixture('getComputedStyle', () => ({ borderRadius: '9px' }));
  fixture('ResizeObserver', class {
    constructor(cb) { observe = cb; }
    observe() {}
    disconnect() { observe = null; }
  });
  const root = { querySelector: () => active, querySelectorAll: () => [active], scrollLeft: 0 };
  const plate = { style: {}, animate(keys) { frames = keys; return { playState: 'finished', cancel: noop }; } };
  fx.refs = [{ current: root }, { current: plate }];
  let previous;
  for (let i = 0; i < 128; i++) {
    const x = pick(900), y = pick(2) * 34, width = pick(120) + 36, height = 32;
    active = { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height };
    root.clientWidth = width + pick(500);
    fx.reduced = !pick(4);
    frames = undefined;
    fx.draw(effects.SlidingSegments, { selection: i });
    const dispose = fx.effect();
    observe();
    assert.equal(plate.hidden, false);
    assert.deepEqual(plate.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: '32px', borderRadius: '9px' });
    assert.ok(root.scrollLeft <= x && root.scrollLeft + root.clientWidth >= x + width);
    assert.equal(Boolean(frames), !fx.reduced && previous?.y === y);
    if (frames) {
      assert.ok(frames.length > 1);
      assert.equal(frames[0].transform, 'translateX(' + (previous.x - x) + 'px) scaleX(' + (1 + (previous.width / width - 1)) + ')');
    }
    previous = { x, y, width };
    if (!pick(8)) {
      active.offsetWidth = 0;
      observe();
      assert.equal(plate.hidden, true);
      previous = undefined;
    }
    dispose();
    assert.equal(observe, null);
  }
});

test('P13 · the latest clipboard attempt owns feedback, never a previous delivery', async t => {
  const fixture = globals(t), fx = hooks(t);
  const pending = [];
  let timer;
  fixture('window', { isSecureContext: true, setTimeout(fn) { timer = fn; return 1; }, clearTimeout() { timer = undefined; } });
  fixture('navigator', { clipboard: { writeText: () => new Promise((ok, fail) => pending.push(success => success ? ok() : fail())) } });
  for (const first of [false, true]) for (const second of [false, true]) for (const late of [false, true]) {
    const draw = id => fx.draw(effects.MailCode, { messageId: id, code: '123456' }).props.children.map(child => child.props);
    draw(1);
    const dispose = fx.effect();
    const clicks = [draw(1)[0].onClick(), draw(1)[0].onClick()];
    for (const index of late ? [1, 0] : [0, 1]) {
      pending[index]([first, second][index]);
      await clicks[index];
    }
    const [button, status] = draw(1);
    assert.equal(button['data-copy-state'], second ? 'copied' : 'failed');
    assert.equal(status.children, second ? '验证码已复制' : '验证码复制失败');
    timer();
    assert.equal(draw(1)[0]['data-copy-state'], 'idle');
    const stale = draw(1)[0].onClick();
    dispose();
    draw(2);
    const unmount = fx.effect();
    pending[2](true);
    await stale;
    assert.equal(draw(2)[0]['data-copy-state'], 'idle');
    assert.equal(timer, undefined);
    unmount();
    pending.length = 0;
  }
});

test('P14 · preview column count survives early clicks and partial resizes', t => {
  const pick = random(14), fx = hooks(t);
  let resize;
  globals(t)('ResizeObserver', class {
    constructor(cb) { resize = cb; }
    observe() {}
    disconnect() { resize = null; }
  });
  for (let i = 0; i < 64; i++) {
    const cells = Array.from({ length: 4 + pick(9) }, () => ({ offsetWidth: pick(2) * 120 }));
    const span = () => cells.filter(cell => cell.offsetWidth > 0).length || cells.length;
    fx.value = undefined;
    const { headerRef, prepareSpan } = effects.useTableSpan();
    const cleanup = headerRef({ querySelectorAll: () => cells });
    prepareSpan({ closest: () => ({ tHead: { rows: [{ cells }] } }) });
    assert.equal(fx.value, span());
    const entry = target => ({ target, contentRect: { width: target.offsetWidth } });
    resize(cells.map(entry));
    for (let j = 0; j < 24; j++) {
      const cell = cells[pick(cells.length)];
      cell.offsetWidth = j < 12 ? 0 : pick(2) * 150;
      resize([entry(cell)]);
      assert.equal(fx.value, span());
    }
    cleanup();
    assert.equal(resize, null);
  }
});

test('P15 · sidebar and list hover surfaces hide and resume at current row coordinates', t => {
  const pick = random(15), fx = hooks(t);
  t.mock.method(require('react'), 'useContext', () => ({ isStatic: false }));
  for (const tag of ['span', 'li', 'div']) {
    fx.index = 0;
    fx.refs = [];
    const { pill, place, hide } = effects.useHoverPill('', tag);
    const surface = { hidden: true, style: {} };
    pill.props.ref(surface);
    const { x, y } = pill.props.style;
    for (let i = 0; i < 64; i++) {
      const row = { x: pick(32), y: pick(3200), width: 200 + pick(1400), height: 30 + pick(60) };
      place(row, !surface.hidden);
      assert.deepEqual([x.get(), y.get()], [row.x, row.y]);
      assert.deepEqual(surface.style, { width: row.width + 'px', height: row.height + 'px' });
      assert.equal(surface.hidden, false);
      if (pick(2)) {
        hide();
        assert.equal(surface.hidden, true);
      }
    }
    pill.props.ref(null);
    hide();
  }
});

test('P16 · row actions keep the original address, preview origin and OTP link', () => {
  const pick = random(16);
  for (let n = 1; n < 48; n++) {
    const address = 'a'.repeat(n) + '+tag@service.example';
    const label = '用途'.repeat(n);
    const link = '/otp/' + pick(900000);
    const actions = [];
    const currentTarget = { id: n + 50 };
    const addressRow = ui.EmailAddressCell({ address, label, onCopy: addr => actions.push(addr) });
    const find = (tree, label) => {
      if (tree?.props?.['aria-label'] === label) return tree.props;
      for (const node of [tree?.props?.children].flat()) {
        if (!node?.props) continue;
        const found = find(node, label);
        if (found) return found;
      }
    };
    find(addressRow, address).onClick();
    const read = ui.MailboxReadButton({ unread: 0, onClick: () => actions.push('read') });
    find(read, '查看邮件').onClick();
    const preview = ui.MailboxPreviewButton({ rowId: n, aliasId: n + 50, expanded: false, onToggle: el => actions.push(el) });
    find(preview, '预览最新来信').onClick({ currentTarget });
    assert.deepEqual(actions, [address, 'read', currentTarget]);
    const otp = ui.MailboxOtpButton({ value: link });
    assert.equal(otp.props.value, link);
    assert.equal(otp.props.label, '复制取码');
  }
});

function exactArrival(n) {
  const now = 1_800_000_000_000 + n;
  const item = {
    alias_id: 9, account_id: 2, message_id: n, address: 'target@example.test',
    is_vaulted: false, archived_ms: now - 1, received_ms: now - 80,
    sender: 'Example', subject: 'Code 123456', otp: '123456', note: '',
  };
  return {
    type: 'new_mail', exact: true, addresses: [item.address], synced_accounts: [2],
    recent: { partial: true, more: false, server_ms: now, items: [item] },
    trace: { id: n.toString(16).padStart(32, '0'), message_id: n, alias_id: 9, sent_ms: now },
  };
}

test('P17 · only a single fresh, non-vault, route-matched push may bypass the snapshot', () => {
  assert.match(effects.api.getEventsUrl(), /\/events\?recent=1$/);
  assert.match(effects.api.getEventsUrl('a@example.test'), /\/events\?address=a%40example.test$/);
  const event = exactArrival(5);
  const row = event.recent.items[0];
  for (const bad of [
    {}, { ...event, recent: undefined }, { ...event, exact: false }, { ...event, type: 'vault_changed' },
    { ...event, addresses: ['other@example.test'] }, { ...event, synced_accounts: [4] },
    ...[{ partial: false }, { retry: true }, { more: true }, { items: [row, row] }, { items: [] },
      { server_ms: event.recent.server_ms + 300_000 },
      ...[{ is_vaulted: true }, { alias_id: 0 }, { note: undefined }, { message_id: 0 }, { received_ms: 1 }]
        .map(bad => ({ items: [{ ...row, ...bad }] })),
    ].map(bad => ({ ...event, recent: { ...event.recent, ...bad } })),
  ]) assert.equal(effects.parsePushedArrival(bad), null);
  let rows = [];
  for (let i = 1; i <= 100; i++) {
    const next = effects.parsePushedArrival(exactArrival(i), 1000);
    const merged = effects.mergePartialArrivals(rows, next.rows, 1000);
    assert.equal(merged.more, i > 50);
    rows = merged.rows;
    assert.equal(rows[0].messageId, i);
    assert.equal(rows.length, Math.min(50, i));
    assert.doesNotMatch(rows[0].subject, /123456/);
  }
  const late = effects.parsePushedArrival(exactArrival(68), 1000);
  assert.deepEqual(effects.mergePartialArrivals(rows, late.rows, 1000).rows, rows);
  assert.equal(effects.mergePartialArrivals(rows, [], 301000).rows.length, 0);
});

test('P18 · trace keys require exact delivery identity and never export addresses or message contents', () => {
  const { trace } = exactArrival(9);
  const at = { startedAtMonoMs: 200, receivedUtcMs: trace.sent_ms + 30,
    clock: { sampledAtMonoMs: 100, rttMs: 18, offsetMs: -4 } };
  const parse = (raw = trace, clock = at.clock) => effects.parseArrivalTrace(raw, '9:9', { ...at, clock });
  for (const bad of [{ id: 'bad' }, { message_id: 7 }, { alias_id: 7 }, { sent_ms: -1 }]) {
    assert.equal(parse({ ...trace, ...bad }), undefined);
  }
  const report = (ref, id = '9:9', ready = 50) => effects.arrivalTraceReport(ref, id, ready, 40);
  assert.deepEqual(report(parse()), { id: trace.id, ready_ms: 50, render_ms: 40,
    transit_ms: 26, uncertainty_ms: 10.01 });
  assert.deepEqual(report(parse(trace, { ...at.clock, offsetMs: -34 })), {
    id: trace.id, ready_ms: 50, render_ms: 40, transit_upper_ms: 6.01,
  });
  assert.equal(report(parse(), '7:9'), null);
  assert.equal(report(parse(), '9:9', 39), null);
  for (const clock of [null, { ...at.clock, rttMs: 3001 }, { ...at.clock, sampledAtMonoMs: -400000 },
    { ...at.clock, offsetMs: -50 }]) {
    assert.deepEqual(report(parse(trace, clock)), { id: trace.id, ready_ms: 50, render_ms: 40 });
  }
});

test('P19 · exact pushes overtake slow snapshots, reconcile once and bind the usable button to one trace', async t => {
  const fixture = globals(t);
  hooks(t);
  const cleanups = [], snapshots = [], reports = [];
  const react = require('react');
  t.mock.method(react, 'useMemo', fn => fn());
  t.mock.method(react, 'useEffect', fn => cleanups.push(fn()));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    for (const cleanup of cleanups) cleanup?.();
    effects.clearPerfQueue();
    effects.resetDeliveryTiming();
    effects.api.csrfToken = '';
  });
  fixture('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, location: { pathname: '/admin' } }));
  fixture('document', { hidden: false, visibilityState: 'visible' });
  fixture('fetch', async (url, config) => {
    reports.push({ url, ...config, body: JSON.parse(config.body) });
    return new Response(null, { status: 204 });
  });
  effects.api.csrfToken = 'fixture';
  const stale = Promise.withResolvers(), revoked = Promise.withResolvers();
  let reads = 0, current = true, lost = false;
  const event = exactArrival(8);
  t.mock.method(effects.api, 'recentArrivals', () => {
    reads++;
    if (reads === 1) return stale.promise;
    if (reads === 2) return Promise.resolve({ ...event.recent, partial: false });
    return revoked.promise;
  });
  const feed = effects.useRecentFeed({ authenticated: true, sessionGen: 3, isCurrent: () => current,
    onSnapshot: (rows, newest) => snapshots.push({ rows, newest }), onRevoked: () => { lost = true; } });
  const at = { startedAtMonoMs: performance.now(), receivedUtcMs: Date.now(), clock: null };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(0);
  assert.equal(reads, 0);
  feed.refresh(false, 'initial');
  t.mock.timers.tick(0);
  assert.equal(reads, 1);
  assert.ok(feed.push(event, at));
  assert.equal(snapshots.at(-1).newest.id, '9:8');
  assert.equal(feed.push(event, at), false);
  assert.equal(feed.push(exactArrival(6), at), false);
  assert.equal(reports.length, 0);
  const visible = { sessionGen: 3, targetId: '9:8', messageId: 8, codeId: '9:8', usable: true };
  assert.equal(effects.reportIslandVisible({ ...visible, usable: false }), false);
  assert.equal(effects.reportIslandVisible(visible), true);
  assert.equal(effects.reportIslandVisible(visible), false);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].url, '/admin/api/v1/mail-box/performance?trace=1');
  assert.equal(reports[0].headers['X-CSRF-Token'], 'fixture');
  assert.equal(reports[0].body.id, event.trace.id);
  assert.deepEqual(Object.keys(reports[0].body).sort(), ['id', 'ready_ms', 'render_ms']);
  stale.resolve({ server_ms: event.recent.server_ms - 1, items: [], more: false });
  await settle();
  assert.equal(snapshots.length, 1);
  t.mock.timers.tick(100);
  await settle();
  assert.equal(reads, 2);
  assert.equal(snapshots.at(-1).newest, undefined);
  assert.equal(snapshots.at(-1).rows[0].id, '9:8');
  assert.equal(feed.push(event, at), false);
  assert.equal(feed.push(exactArrival(6), at), false);
  for (let i = 9; i < 18; i++) assert.ok(feed.push(exactArrival(i), at));
  assert.equal(reads, 2);
  feed.refresh(false);
  t.mock.timers.tick(0);
  assert.equal(reads, 3);
  assert.ok(feed.push(exactArrival(19), at));
  revoked.reject(new effects.ApiError('expired', 401));
  await settle();
  assert.ok(lost);
  current = false;
  assert.equal(feed.push(exactArrival(20), at), false);
});

test('P20 · the on-demand performance panel still validates samples and honours delivery opt-out', async t => {
  const fixture = globals(t);
  fixture('document', { hidden: false });
  const requests = [];
  let enabled = false;
  fixture('fetch', async (url, options) => {
    requests.push([url, options.method]);
    return Response.json({ metrics: {
      'client.island_ready_ms': { count: 8, p50: 18, p95: 52, p99: 54 },
      'client.mail_to_island_ms': { count: 8, p50: 21, p95: 47, p99: 36 },
    }, delivery: { enabled, processed: 8, sampled: 8, failed: 0, retried: 0, slow: [] } });
  });
  effects.api.csrfToken = 'fixture';
  t.after(() => { effects.api.csrfToken = ''; });
  const report = { id: exactArrival(1).trace.id, ready_ms: 10, render_ms: 5 };
  for (enabled of [false, true]) {
    const result = await effects.fetchPerformance(3600);
    assert.equal(result.status, 'ok');
    assert.deepEqual(Object.keys(result.data.metrics), ['client.island_ready_ms']);
    assert.equal(result.data.delivery.enabled, enabled);
    effects.recordArrivalTrace(report);
  }
  const path = '/admin/api/v1/mail-box/performance';
  assert.deepEqual(requests, [[path + '?window=3600', 'GET'], [path + '?window=3600', 'GET'],
    [path + '?trace=1', 'POST']]);
});
