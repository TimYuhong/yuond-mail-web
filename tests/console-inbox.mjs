// node tests/console-inbox.mjs [dist] → serve the printed directory on a
// fresh loopback origin. Run one foreground tab at a time for keyboard focus.
// The real bundle runs against synthetic mail. No API or OS clipboard access.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.argv[2] ?? 'dist';
const html = readFileSync(join(source, 'index.html'), 'utf8');
const charset = '<meta charset="UTF-8" />';
if (!html.includes(charset) || !html.includes('src="./assets/index-')) throw Error('Expected a Vite production build');
const out = mkdtempSync(join(tmpdir(), 'yuond-inbox-'));
cpSync(join(source, 'assets'), join(out, 'assets'), { recursive: true });
writeFileSync(join(out, 'index.html'), html.replace(charset, `${charset}
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'">
  <script>(${checkInbox.toString()})();</script>`));
console.log(out);

function checkInbox() {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) throw Error('Use a loopback origin');
  history.replaceState(null, '', '#/inbox');
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const select = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const account = { id: 1, name: '个人主号', email: 'work@icloud.example', mailbox_type: 'icloud', enabled: true };
  const mails = Array.from({ length: 24 }, (_, i) => {
    const time = Date.now() - i * 60000;
    return {
      // First two rows deliberately share a message ID across different recipients.
      id: 500 - Math.max(1, i), alias_id: 100 + i, account_id: account.id,
      address: 'studio.' + i + '@relay.icloud.example', is_vaulted: i === 2,
      from: '来信 ' + i + ' <sender.' + i + '@example.test>',
      subject: '测试邮件 ' + i + (i === 1 ? ' 较长标题'.repeat(16) : ''),
      unread: true, received_at: new Date(time).toISOString(), archived_ms: time,
    };
  });
  const otp = ['111111', '234567', '', '987654'];
  const body = i => '独立正文 [' + i + ']' + (i === 4 ? '\n长邮件测试'.repeat(90) : '');
  const calls = [], reads = [], responded = new Set(), failures = [];
  // Release A only after B has rendered, even if the app already aborted A.
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  let copied = '';
  let resumeFlags;
  const heldFlags = new Promise(resolve => { resumeFlags = resolve; });
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { copied = text; } } });
  document.execCommand = () => false;
  window.EventSource = class extends EventTarget { close() {} };
  let failNextPage = false;
  let pausePage, resumePage;
  const reject = reason => {
    failures.push(reason);
    return new Response(null, { status: 400 });
  };
  window.fetch = async (input, options) => {
    const url = new URL(input.url ?? input, location.href);
    const method = options?.method ?? input.method ?? 'GET';
    if (url.origin !== location.origin) return reject('Non-local request');
    const params = url.searchParams;
    const match = url.pathname.match(/\/messages\/(\d+)(\/read)?$/);
    if (match) {
      const i = mails.findIndex(row => row.id === Number(match[1]) && row.address === params.get('address'));
      if (i < 0) return reject('Wrong message/recipient');
      if (match[2]) {
        if (method !== 'POST' || !responded.has(i) || !mails[i].unread) return reject('Premature or duplicate read ' + i);
        reads.push(i);
        mails[i].unread = false;
        return new Response(null, { status: 204 });
      }
      if (method !== 'GET' || params.get('preview') !== '1') return reject('Expected read-only detail fetch');
      calls.push(i);
      if (i === 0) await slow;
      else if (i === 13) await heldFlags;
      else await delay(45);
      if (i === 4 && calls.filter(n => n === i).length === 1) return new Response(null, { status: 503 });
      responded.add(i);
      return Response.json({ ...mails[i], to: mails[i].address, text: body(i), has_html: i === 4,
        // The API may wrap text in a safe document even when has_html is false.
        html: i === 4 ? '<p>网页正文</p>' : '<pre>' + body(i) + '</pre>',
        otp: otp[i] ?? '', html_url: '', attachments: [] });
    }
    // A slow foreground run can reach the 10-second arrival poll. It reports
    // fetch timing even for an empty inbox. Accept only that local metric.
    if (method === 'POST' && url.pathname === '/admin/api/v1/mail-box/performance') {
      const { samples } = JSON.parse(options.body);
      if (!Array.isArray(samples) || !samples.length || !samples.every(sample =>
        sample.name === 'island_fetch_ms' && Number.isFinite(sample.ms) && sample.ms >= 0)) {
        return reject('Unexpected performance sample');
      }
      return new Response(null, { status: 204 });
    }
    if (method !== 'GET' || url.pathname.endsWith('/html')) {
      return reject('Unexpected request ' + method + ' ' + url.pathname +
        ' · details ' + calls.join(',') + ' · reads ' + reads.join(','));
    }
    switch (url.pathname.split('/').pop()) {
      case 'session': return Response.json({ data: { admin: { id: 1, username: '模拟' },
        csrf_token: 'fixture', expires_at: new Date(Date.now() + 3600000).toISOString() } });
      case 'accounts': return Response.json({ data: { items: [account],
        pagination: { limit: 30, offset: 0, total: 1, has_more: false } } });
      case 'inbox': {
        const state = params.get('state');
        if (state === 'unread' && reads.includes(12)) await heldFlags;
        const start = Number(params.get('cursor')?.slice(1) || 0);
        if (start && failNextPage) {
          failNextPage = false;
          return new Response(null, { status: 503 });
        }
        if (start && pausePage) {
          pausePage = false;
          await new Promise(resolve => { resumePage = resolve; });
        }
        const matches = params.has('after') ? [] : mails.filter(row =>
          state === 'all' || row.unread === (state === 'unread'));
        const end = start + Number(params.get('limit'));
        return Response.json({ items: matches.slice(start, end), first_cursor: matches.length > start ? 'i' + start : null,
          next_cursor: matches.length > end ? 'n' + end : null });
      }
      case 'unread': return Response.json({ summary: {} });
      case 'vault': return Response.json({ items: [], total_vault_count: 0, account_counts: {} });
      case 'recent-arrivals': return Response.json({ server_ms: Date.now(), items: [], more: false });
      case 'clock': return Response.json({ server_ms: Date.now() });
      default: return new Response(null, { status: 404 });
    }
  };

  const buttons = () => all('#inbox-history .op-notice-open');
  const selected = () => all('#inbox-history li[data-selected]');
  const reader = () => select('.history-reader');
  const text = () => select('.history-reader .inbox-reader-content [aria-label="纯文本正文"]')?.textContent;
  const code = () => select('.history-reader .latest-mail-otp');
  const assert = (ok, message) => { if (!ok) throw Error(message); };
  async function wait(test, label) {
    const end = performance.now() + 16000;
    while (!test()) {
      assert(!failures.length, failures[0] + ' · waiting for ' + label);
      assert(performance.now() < end, 'Timeout ' + label);
      await delay(25);
    }
  }
  const geometry = () => buttons().map(button => {
    const row = button.closest('li');
    return [row.offsetTop, row.offsetHeight];
  });
  const overflow = () => {
    for (const el of [document.documentElement, select('#inbox-history'), reader()]) {
      if (el?.clientWidth) assert(el.scrollWidth <= el.clientWidth + 1, 'Horizontal overflow ' + (el.id || el.tagName));
    }
  };
  const settled = () => wait(() => {
    const rect = reader().getBoundingClientRect();
    return rect.right <= innerWidth + 1 && rect.width > 0 && getComputedStyle(reader()).visibility === 'visible';
  }, 'reader in viewport');
  async function close() {
    select('.history-reader-back').click();
    await wait(() => !text() && !selected().length && buttons()[0]?.offsetWidth, 'back to list');
    if (getComputedStyle(reader()).position === 'absolute') await wait(() => getComputedStyle(reader()).visibility === 'hidden', 'closed reader');
  }
  async function run() {
    await wait(() => buttons().length === mails.length, 'initial list');
    await document.fonts.ready;
    await delay(400);
    assert(!selected().length && !text() && !reads.length, 'Initial selection or read');
    const initial = JSON.stringify(geometry());
    const stable = stage => assert(JSON.stringify(geometry()) === initial, 'List rows moved on ' + stage);
    overflow();
    buttons()[0].click();
    await wait(() => calls.includes(0) && select('.history-reader-back'), 'delayed request');
    assert(!reads.length, 'Marked before loading');
    const list = select('#inbox-history');
    assert(list.hasAttribute('data-radix-scroll-area-viewport'), 'Native scrollbar replaced the shared mail rail');
    assert(selected()[0]?.querySelector('.inbox-message-active-bg'), 'Missing mail selection spring');
    const split = () => list.offsetWidth > 0 && reader().getBoundingClientRect().left >= list.getBoundingClientRect().right - 1;
    // On a phone, return to the retained list before selecting another row.
    await settled();
    const desktop = split();
    if (innerWidth < 768 || (innerWidth < 1024 && innerHeight <= 500)) assert(!desktop, 'Expected phone reader');
    if (innerWidth >= 1440 && innerHeight >= 650) assert(desktop, 'Expected split view');
    if (!desktop) await close();
    buttons()[1].click();
    await wait(() => text() === body(1) && code() && reads.includes(1), 'second message');
    release();
    await wait(() => responded.has(0), 'late response');
    await settled();
    assert(text() === body(1) && code().textContent.includes(otp[1]), 'Stale text or OTP');
    assert(selected().length === 1 && selected()[0] === buttons()[1].closest('li'), 'Selected wrong row');
    assert(reads.join() === '1', 'Late response marked read');
    const rect = reader().getBoundingClientRect();
    assert(rect.left >= -1 && rect.right <= innerWidth + 1 && rect.height > 100, 'Reader bounds');
    if (desktop) {
      assert(split() && list.clientWidth > 230 && rect.width > 260, 'Columns overlap');
      stable('read');
    } else assert(rect.width >= innerWidth * 0.75, 'Narrow reader too small');
    overflow();
    code().click();
    await wait(() => copied === otp[1] && code().dataset.copyState === 'copied', 'copy OTP');
    // Rapidly change selection using the fixed toolbar. Back to the same
    // letter must reuse its body and must not replay the clipboard feedback.
    const step = label => reader().querySelector('[aria-label="' + label + '"]').click();
    step('下一封');
    await wait(() => calls.includes(2), 'next request');
    step('上一封');
    await wait(() => text() === body(1), 'back to cached letter');
    assert(calls.filter(i => i === 1).length === 1 && code()?.dataset.copyState === 'idle', 'Cache or feedback leaked');
    step('下一封');
    await wait(() => text() === body(2) && reads.includes(2), 'vault message');
    assert(!code(), 'OTP leaked to next message');
    assert(!reader().querySelector('iframe, [role="radio"]'), 'Text-only fallback offered a webpage');
    if (desktop) stable('switch');
    await close();
    stable('close');
    overflow();

    const unread = all('[aria-controls="inbox-history"]').find(el => el.textContent.trim() === '未读');
    assert(unread, 'Missing unread filter');
    unread.click();
    await wait(() => buttons().length === mails.length - 2 && list.getAttribute('aria-busy') !== 'true', 'unread list');
    buttons()[1].focus();
    buttons()[1].click(); // rows 1 and 2 have already left the unread list
    await wait(() => text() === body(3) && reads.includes(3), 'unread selection');
    await wait(() => buttons().length === mails.length - 3, 'read flag refresh');
    await delay(260);
    assert(text() === body(3), 'Reader lost selection after flag refresh');
    assert(reads.join() === '1,2,3' && mails[0].unread, 'Unexpected read flags');

    // Focus follows a disappearing unread row. The next letter fails on its
    // first attempt and must not mark anything read or reuse the previous OTP.
    if (desktop) {
      assert(document.activeElement === list, 'Lost keyboard focus after flag refresh');
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    } else step('下一封');
    await wait(() => reader().querySelector('[role="alert"] button'), 'retry action');
    await settled();
    assert(!code() && !text() && mails[4].unread, 'Stale data after failure');
    reader().querySelector('[role="alert"] button').click();
    await wait(() => reader().querySelector('iframe') && reads.includes(4), 'HTML retry');
    const control = label => [...reader().querySelectorAll('button')].find(b => b.textContent.trim() === label);
    const frame = reader().querySelector('iframe');
    assert(frame.hasAttribute('sandbox') && frame.srcdoc.includes('网页正文'), 'Missing sandboxed HTML');
    assert(control('网页')?.getAttribute('aria-checked') === 'true', 'HTML is not the default');
    const plate = reader().querySelector('[data-sliding-segments] .op-seg-plate');
    const plain = reader().querySelector('[aria-label="纯文本正文"]');
    const web = frame.parentElement;
    assert(plate && plain.inert && !web.inert, 'Missing shared mode selector or inactive panel');
    assert(control('网页').getAttribute('aria-controls') === web.id &&
      control('纯文本').getAttribute('aria-controls') === plain.id, 'Mismatched mode targets');
    control('纯文本').click();
    await wait(() => text() === body(4) && web.inert && !plain.inert, 'plain alternative');
    plain.scrollTop = 135;
    const saved = plain.scrollTop;
    control('网页').click();
    await wait(() => control('网页').getAttribute('aria-checked') === 'true' && frame.offsetWidth, 'HTML restored');
    assert(reader().querySelector('iframe') === frame, 'Recreated iframe on mode change');
    control('网页').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await wait(() => control('纯文本').getAttribute('aria-checked') === 'true' &&
      getComputedStyle(web).visibility === 'hidden' && getComputedStyle(plain).opacity === '1', 'plain again');
    assert(saved > 0 && plain.scrollTop === saved && !plain.inert && web.inert, 'Lost plain scroll or focus isolation');
    assert(plate.isConnected && reader().querySelector('iframe') === frame, 'Remounted mode selector or HTML');
    await wait(() => Math.abs(plate.offsetLeft - control('纯文本').offsetLeft) <= 1, 'mode indicator alignment');
    control('删除邮件').click();
    await wait(() => select('[role="dialog"]'), 'delete confirmation');
    all('[role="dialog"] button').find(b => b.textContent.trim() === '取消').click();
    await wait(() => !select('[role="dialog"]'), 'cancel deletion');
    assert(text() === body(4), 'Lost mail on cancel');
    await close();
    await wait(() => buttons().length === mails.length - 4, 'retry flag refresh');
    list.scrollTop = 440;
    const scrolled = list.scrollTop;
    const deep = buttons()[8];
    deep.click();
    await wait(() => text() === body(12) && reads.includes(12), 'scrolled selection');
    await settled();
    // Hold the refresh and next detail until we reopen 12 from the cache.
    step('下一封');
    await wait(() => calls.includes(13), 'filtered switch');
    step('上一封');
    await wait(() => text() === body(12), 'filtered return');
    resumeFlags();
    await wait(() => buttons().length === mails.length - 5 && responded.has(13), 'filtered reconcile');
    assert(text() === body(12), 'Late response replaced cached letter');
    await close();
    assert(scrolled > 0 && list.scrollTop === scrolled, 'Scroll changed on return ' + scrolled + ' → ' + list.scrollTop);
    assert(!failures.length, failures[0]);
    assert(reads.join() === '1,2,3,4,12', 'Unexpected reads after retry');
    // Grow only the already-read scope. A restored session should reopen a
    // validated delivery without transitioning any new letter to read.
    const earlierReads = reads.join();
    for (let i = mails.length; i < 92; i++) {
      const time = mails[0].archived_ms - i * 60000;
      mails.push({ ...mails[0], id: 500 - i, alias_id: 100 + i, unread: false,
        subject: '分页测试 ' + i, address: 'page.' + i + '@example.test',
        archived_ms: time, received_at: new Date(time).toISOString() });
    }
    const read = mails.filter(row => !row.unread);
    const letter = i => body(mails.indexOf(read[i]));
    const readTab = () => all('[aria-controls="inbox-history"]').find(el => el.textContent.trim() === '已读');
    readTab().click();
    await wait(() => buttons().length === 30 && list.getAttribute('aria-busy') === 'false', 'multi-page list');
    const divider = select('.history-divider');
    assert((divider.offsetWidth > 0) === desktop, 'Unexpected split control');
    if (desktop) {
      const width = list.offsetWidth;
      const resize = key => divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      resize('ArrowLeft');
      await wait(() => list.offsetWidth < width, 'narrow split');
      resize('Enter');
      await wait(() => list.offsetWidth === width, 'reset split');
    }

    buttons()[29].click();
    await wait(() => text() === letter(29), 'end of page');
    failNextPage = true;
    step('下一封');
    await wait(() => !failNextPage && list.getAttribute('aria-busy') === 'false', 'failed next page');
    assert(text() === letter(29), 'Lost the old letter on failed page');
    pausePage = true;
    step('下一封');
    await wait(() => !!resumePage, 'pending next page');
    await close();
    resumePage();
    await delay(120);
    assert(!selected().length && !text(), 'Pending page reopened a closed reader');

    buttons()[29].click();
    await wait(() => text() === letter(29), 'reopen last letter');
    if (desktop) {
      buttons()[29].focus();
      buttons()[29].dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    } else step('下一封');
    await wait(() => text() === letter(30), 'forward boundary');
    if (desktop) assert(document.activeElement === buttons()[0], 'Lost keyboard focus while paging');
    step('上一封');
    await wait(() => text() === letter(29), 'backward boundary');
    step('下一封');
    await wait(() => text() === letter(30), 'read second page');
    list.scrollTop = 303;
    const beforeExit = list.scrollTop;
    location.hash = '#/tasks';
    await wait(() => !select('#inbox-history'), 'leave route');
    location.hash = '#/inbox';
    await wait(() => text() === letter(30), 'resume reader');
    assert(readTab().getAttribute('aria-checked') === 'true', 'Lost state filter');
    assert(beforeExit > 0 && select('#inbox-history').scrollTop === beforeExit, 'Lost list position');
    assert(reads.join() === earlierReads, 'Restoring a reader changed read flags');
    assert(!failures.length, failures[0]);
    return 'PASS inbox ' + innerWidth + 'px · ' + (desktop ? 'split' : 'single') + ' · OTP / flags / retry / HTML / cancel / paging / scroll / resume';
  }
  function report(result) {
    const output = document.createElement('output');
    output.style.cssText = 'position:fixed;inset:0 auto auto 0;background:white;color:black;z-index:9999';
    output.textContent = result;
    document.body.append(output);
  }
  run().then(report, error => report('FAIL ' + error.message));
}
