// node tests/console-preview.mjs [dist] → serve the printed directory on loopback.
// Run at 390 / 1024 / 1512 / 1920 px and with ?noimap. Only synthetic mail is used.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.argv[2] ?? 'dist';
const out = mkdtempSync(join(tmpdir(), 'yuond-preview-'));
const html = readFileSync(join(source, 'index.html'), 'utf8');
if (!html.includes('<head>') || !html.includes('src="./assets/index-')) throw Error('Expected a Vite production build');
cpSync(join(source, 'assets'), join(out, 'assets'), { recursive: true });
writeFileSync(join(out, 'index.html'), html.replace('<head>', `<head>
  <meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none'">
  <script>(${checkPreview.toString()})();</script>`));
console.log(out);

function checkPreview() {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) throw Error('Use a loopback origin');
  history.replaceState(null, '', '#/aliases?filter=icloud');
  const imap = !location.search.includes('noimap');
  const account = { id: 1, name: '个人主号', email: 'work@icloud.example', mailbox_type: 'icloud', enabled: true };
  const items = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1, account_id: 1, account_email: account.email, label: '设计稿评审', unread: 0,
    address: 'atelier.' + i + '@relay.icloud.example', enabled: true, last_sync_status: 'ok',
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
      case 'accounts': return ok(bucket([account]));
      case 'aliases': return ok({ ...bucket(items), counts: { all: 30, icloud: 30, custom: 0, unread: 0 } });
      case 'unread': return Response.json({ summary: {} });
      case 'vault': return Response.json({ items: [], total_vault_count: 0, account_vault_count: 0, account_counts: {} });
      case 'recent-arrivals': return Response.json({ server_ms: Date.now(), items: [], more: false });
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
  const button = n => select('#alias-preview-trigger-' + n);
  async function run() {
    await wait(() => button(3), 'list');
    await document.fonts.ready;
    await delay(400);
    const table = select('.aliases-table');
    if (table.hasAttribute('data-imap') !== imap) throw Error('IMAP fixture');
    const headers = Array.from(table.querySelectorAll('thead th')).filter(el => el.offsetWidth);
    const geometry = () => headers.map(el => [el.offsetLeft, el.offsetWidth]);
    const initial = geometry();
    if (matchMedia('(min-width: 768px)').matches) {
      for (const column of ['account', 'status', 'address', 'actions']) {
        if (!headers.some(el => el.classList.contains('mail-col-' + column))) throw Error('Missing ' + column);
      }
    }
    if (headers.length && table.offsetWidth >= 1150 &&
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
    button(1).click();
    await wait(() => select('.latest-mail-otp'), 'delayed code');
    await wait(() => {
      const fold = select('.latest-preview-motion');
      return fold && fold.clientHeight >= fold.scrollHeight - 1 && fold.clientHeight > 0;
    }, 'unclipped content');
    check('open');
    for (const id of [2, 3, 3, 3]) {
      button(id).click();
      await delay(80);
      check('switch ' + id);
    }
    await wait(() => select('.latest-mail-subject')?.textContent === '预览 3' && !select('[id^="closing-preview-"]'), 'switch');
    if (select('.latest-mail-otp')) throw Error('Stale OTP');
    button(3).click();
    await delay(40);
    check('closing');
    await wait(() => !select('.aliases-r51-preview-cell'), 'collapse');
    check('closed');
    const layout = headers.length ? headers.length + ' columns' : 'cards';
    return 'PASS ' + innerWidth + 'px · ' + layout + ' · IMAP ' + imap;
  }
  function report(result) {
    const output = document.createElement('output');
    output.style.cssText = 'position:fixed;inset:0 auto auto 0;background:white;color:black;z-index:9999';
    output.textContent = result;
    document.body.append(output);
  }
  run().then(report, error => report('FAIL ' + error.message));
}
