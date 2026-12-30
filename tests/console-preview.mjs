// node tests/console-preview.mjs [dist] → serve the printed directory on loopback.
// Run at 320 / 390 / 1024 / 1512 / 1920 px, optionally with ?noimap,
// ?page=vault, ?page=account or ?page=island. Append &lateheader to defer table measurement.
// Only synthetic mail is used.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.argv[2] ?? 'dist';
const out = mkdtempSync(join(tmpdir(), 'yuond-preview-'));
const html = readFileSync(join(source, 'index.html'), 'utf8');
if (!html.includes('<meta charset="UTF-8" />') || !html.includes('src="./assets/index-')) throw Error('Expected a Vite production build');
cpSync(join(source, 'assets'), join(out, 'assets'), { recursive: true });
writeFileSync(join(out, 'index.html'), html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none'">
  <script>(${checkPreview.toString()})();</script>`));
console.log(out);

function checkPreview() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) throw Error('Use a loopback origin');
  const page = new URLSearchParams(location.search).get('page');
  const island = page === 'island';
  const issues = [];
  window.addEventListener('error', e => { if (/ResizeObserver/.test(e.message)) issues.push(e.message); });
  let arrival;
  let written;
  const otp = innerWidth < 360 ? 'AB123456' : '582174';
  if (island) Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => { written = text; } },
  });
  const accountPage = page === 'account';
  const vault = page === 'vault';
  history.replaceState(null, '', accountPage ? '#/accounts/1' : vault ? '#/vault' : '#/aliases?filter=icloud');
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
  const items = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1, account_id: 1, account_email: account.email, label: '设计稿评审', unread: [100, 99][i] ?? 0,
    address: 'atelier.' + i + '@relay.icloud.example', enabled: true, last_sync_status: 'ok',
    created_at: new Date(Date.UTC(2026, 11, 20, 6, 59 - i)).toISOString(),
    latest_received_at: new Date().toISOString(),
    ...(imap ? { imap_password: 'fixture', client_id: 'fixture', refresh_token: 'fixture' } : {}),
  }));
  const bucket = rows => ({ items: rows, pagination: { limit: 30, offset: 0, total: rows.length, has_more: false } });
  const ok = data => Response.json({ data });
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  window.EventSource = class extends EventTarget { close() {} };
  window.fetch = async (request, options) => {
    const url = new URL(request.url ?? request, location.href);
    if (url.origin !== location.origin || (options?.method ?? request.method ?? 'GET') !== 'GET') throw Error('Read only');
    switch (url.pathname.split('/').pop()) {
      case 'session': return ok({ admin: { id: 1, username: '模拟' }, csrf_token: 'demo', expires_at: new Date(Date.now() + 3600000).toISOString() });
      case '1': return ok({ account, aliases: items, account_vault_count: 0 });
      case 'accounts': return ok(bucket([account]));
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
        } else if (island) await delay(100);
        return Response.json({ server_ms: Date.now(), items: arrival ? [arrival] : [], more: false });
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
  async function copyArrival() {
    const selector = '.arrival-code-slot .op-code-copy';
    await wait(() => select(selector + ' svg path'), 'code ready');
    const copy = select(selector);
    copy.focus();
    await delay(350);
    const row = copy.closest('.op-code-row');
    if (row.scrollWidth > row.clientWidth + 1 || copy.clientHeight < 44 ||
        copy.getBoundingClientRect().right > innerWidth || copy.scrollWidth > copy.clientWidth + 1) {
      throw Error('Island overflow or undersized target');
    }
    const initial = copy.querySelector('path').getAttribute('d');
    const paths = new Set([initial]);
    const observer = new MutationObserver(() => paths.add(copy.querySelector('path').getAttribute('d')));
    observer.observe(copy, { attributes: true, subtree: true, attributeFilter: ['d'] });
    copy.click();
    await wait(() => copy.getAttribute('aria-busy') === 'true', 'copy verification');
    if (copy.dataset.copied || written) throw Error('Acknowledged before verification');
    await wait(() => copy.dataset.copied && written === otp, 'copy completion');
    // The browser may throttle rAF to one frame per second in the background.
    // Check the whole transition, including the reverse flight.
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.hasAttribute('data-quiet');
    await wait(() => !copy.dataset.copied && copy.querySelector('path').getAttribute('d') === initial, 'reset');
    observer.disconnect();
    if (!reduced && paths.size < 3) throw Error('Static copy icon');
    return 'PASS island ' + innerWidth + 'px · verified, morphed and reset';
  }

  async function run() {
    if (island) return copyArrival();
    await wait(() => button(3), 'list');
    await document.fonts.ready;
    await delay(400);
    const table = button(1).closest('table');
    if (document.characterSet !== 'UTF-8' || document.body.textContent.includes('\uFFFD')) throw Error('Encoding');
    if (!vault && table.hasAttribute('data-imap') !== imap) throw Error('IMAP fixture');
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
    button(1).click();
    await wait(() => select('.latest-preview-motion'), 'first frame');
    check('first frame');
    await wait(() => select('.latest-mail-otp'), 'delayed code');
    await wait(() => {
      const fold = select('.latest-preview-motion');
      return fold && fold.clientHeight >= fold.scrollHeight - 1 && fold.clientHeight > 0;
    }, 'unclipped content');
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
    if (parseFloat(getComputedStyle(select('.latest-mail-preview')).paddingBlockStart) < 8) {
      throw Error('Preview has insufficient vertical spacing');
    }
    if (!highlight || Math.abs(highlight.offsetWidth - active.offsetWidth) > 2 ||
        Math.abs(highlight.offsetHeight - active.offsetHeight) > 2) throw Error('Active background clipped');
    const otp = select('.latest-mail-otp');
    if (select('.latest-preview-motion').clientHeight > button(1).closest('tr').offsetHeight + 1) {
      throw Error('Code preview taller than mailbox');
    }
    if (otp.querySelector('code')?.textContent !== '123456' ||
        otp.querySelector('.latest-mail-otp-action')?.textContent !== '复制') throw Error('Missing copy action');
    for (const id of [2, 3, 3, 3]) {
      button(id).click();
      await delay(80);
      check('switch ' + id);
    }
    await wait(() => select('.latest-mail-subject')?.textContent === '预览 3' && !select('[id^="closing-preview-"]'), 'switch');
    if (select('.latest-mail-otp')) throw Error('Stale OTP');
    await wait(() => select('.latest-preview-motion')?.clientHeight >= 39, 'open after switch');
    if (select('.latest-preview-motion').clientHeight > button(3).closest('tr').offsetHeight + 1) {
      throw Error('Preview taller than mailbox');
    }
    button(3).click();
    await delay(40);
    check('closing');
    await wait(() => !select('.aliases-r51-preview-cell'), 'collapse');
    check('closed');
    // A preview opened at the bottom must scroll into view as it grows.
    if (!button(30)) {
      button(10).closest('tr').scrollIntoView({ block: 'center', behavior: 'instant' });
      await wait(() => button(30), 'incremental rows');
    }
    button(30).closest('tr').scrollIntoView({ block: 'end', behavior: 'instant' });
    const paint = () => new Promise(resolve => requestAnimationFrame(resolve));
    await paint();
    await paint();
    button(30).click();
    await wait(() => select('.latest-mail-subject')?.textContent === '预览 30', 'last row');
    await wait(() => {
      const fold = select('.latest-preview-motion');
      return fold && fold.clientHeight >= fold.scrollHeight - 1 && fold.clientHeight > 0;
    }, 'last row expansion');
    await paint();
    await paint();
    const end = select('.latest-mail-preview').getBoundingClientRect().bottom;
    const bottom = Math.min(innerHeight, select('.op-table-footer')?.getBoundingClientRect().top ?? Infinity,
      table.parentElement.getBoundingClientRect().bottom);
    if (end > bottom + 1) throw Error('Preview below viewport by ' + Math.ceil(end - bottom));
    button(30).click();
    await wait(() => !select('.aliases-r51-preview-cell'), 'last collapse');
    if (issues.length) throw Error(issues.join(', '));
    const layout = headers.length ? headers.length + ' columns' : 'cards';
    return 'PASS ' + (page || 'aliases') + ' ' + innerWidth + 'px · ' + layout + ' · IMAP ' + imap;
  }
  function report(result) {
    const output = document.createElement('output');
    output.style.cssText = 'position:fixed;inset:0 auto auto 0;background:white;color:black;z-index:9999';
    output.textContent = result;
    document.body.append(output);
  }
  run().then(report, error => report('FAIL ' + error.message));
}
