// Run with Node 24 from the repository root. All inputs are synthetic.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { reconcileAliasItems } from '../src/lib/aliasReconcile.ts';
import { DirectoryCache } from '../src/lib/directoryCache.ts';
import { allMail, boundaryMail, newerThan, parseHistory, resumeMail } from '../src/lib/inboxHistory.ts';
import { createMailRefresh } from '../src/lib/mailRefresh.ts';
import { matchingDates, restoreDates } from '../src/lib/mailboxDirectory.ts';
import { sharedSignal } from '../src/lib/motionSignals.ts';
import { mergeNotificationHistory } from '../src/lib/notificationHistory.ts';
import { senderIconDomain } from '../src/lib/senderBrand.ts';
import { computeClockEstimate, estimateSseTransitMs, enqueuePendingSseRender } from '../src/lib/sseTiming.ts';

// Resolve only extensionless sibling imports from the production TS modules.
const lib = new URL('../src/lib/', import.meta.url).href;
const hook = registerHooks({
  resolve(id, ctx, next) {
    const sibling = ctx.parentURL?.startsWith(lib) && id.startsWith('./') && !id.slice(2).includes('.');
    return next(sibling ? id + '.ts' : id, ctx);
  },
});
const { buildAccountRows } = await import('../src/lib/accountHealth.ts');
const { parseArrivals, codeOnly } = await import('../src/lib/recentCodes.ts');
hook.deregister();

const bits = [false, true];
function* subsets(items) {
  for (let mask = 0; mask < 2 ** items.length; mask++) yield items.filter((_, i) => mask & (1 << i));
}
const server = 1700000000000;
const delivery = { id: 1, alias_id: 1, account_id: 1, is_vaulted: false, unread: false,
  address: 'inbox@box.test', subject: '通知', from: '测试', received_at: '2023-11-14T22:13:20Z',
  archived_ms: server, archived_ns: '1700000000000000000' };
const page = items => ({ items, first_cursor: items.length ? 'pinned' : null, next_cursor: null });

test('P17 · continuous reading chooses the closest surviving delivery, including nanosecond ties', () => {
  // This sequence is specified independently of the production comparator.
  const rows = [
    { ...delivery, id: 2, archived_ms: server + 1, archived_ns: '1700000000001000000' },
    { ...delivery, id: 3, archived_ns: '1700000000000000001' },
    { ...delivery, id: 5 },
    { ...delivery, alias_id: 2 },
    delivery,
  ];
  for (const kept of subsets(rows)) {
    assert.deepEqual(parseHistory(page(kept), allMail).items, kept);
    for (const [i, pivot] of rows.entries()) {
      const older = rows.slice(i + 1).filter(row => kept.includes(row));
      const newer = rows.slice(0, i).filter(row => kept.includes(row));
      assert.equal(boundaryMail(kept, pivot, 1), older.at(0));
      assert.equal(boundaryMail(kept, pivot, -1), newer.at(-1));
      assert.equal(resumeMail(kept, pivot), kept.includes(pivot) ? pivot : null);
    }
    if (kept.length > 1) assert.throws(() => parseHistory(page(kept.toReversed()), allMail));
  }
  for (const [i, a] of rows.entries()) for (const [j, b] of rows.entries()) {
    assert.equal(newerThan(a, b), i < j);
  }
});

test('P18 · scope, owner and read filters intersect, and restored selection cannot mark a letter read', () => {
  for (const account_id of [1, 2]) for (const unread of bits) for (const is_vaulted of bits) {
    const row = { ...delivery, account_id, is_vaulted, unread };
    const accepted = (account_id === 1 && !is_vaulted && !unread);
    assert.equal(resumeMail([row], delivery), accepted ? row : null);
    for (const scope of ['all', 'vault', 'external']) for (const state of ['all', 'read', 'unread']) {
      for (const accountId of [null, 1, 2]) {
        const parse = () => parseHistory(page([row]), { ...allMail, scope, state, accountId });
        if (['all', is_vaulted ? 'vault' : 'external'].includes(scope) &&
            ['all', unread ? 'unread' : 'read'].includes(state) && [null, account_id].includes(accountId)) {
          assert.equal(parse().items[0], row);
        } else assert.throws(parse, /收件列表数据异常/);
      }
    }
  }
});

test('P19 · account health never upgrades unknown or disconnected channels, counts stay exact', () => {
  for (const enabled of bits) for (const sync of ['ok', 'error', null]) {
    for (const phase of ['loading', 'failed', 'ready']) for (const connected of [true, false, undefined]) {
      for (const alias_count of [null, 0, 99, 100, 1200]) {
        const base = { enabled, alias_count, last_sync_status: sync, email: 'custom@sub.test' };
        const [legacy, modern, cloud] = buildAccountRows([
          { ...base, id: 1 }, { ...base, id: 2, mailbox_type: 'custom', email: 'owner@sub.test' },
          { ...base, id: 3, email: 'owner@icloud.test' },
        ], [{ domain: 'SUB.TEST', in_maddy: true, idle: { connected }, accounts: [{ account_id: 2 }] }], '', phase);
        for (const row of [legacy, modern, cloud]) {
          assert.equal(row.count, alias_count);
          if (!enabled) assert.equal(row.status, 'disabled');
          if (row.status === 'ok') assert.ok(enabled && phase === 'ready' && connected && sync === 'ok');
          if (row.status === 'warning' || row.status === 'error') assert.ok(row.attention && row.issue);
        }
        assert.equal(cloud.channel, '待确认');
        assert.notEqual(cloud.status, 'ok');
        assert.ok(legacy.custom && modern.custom && !cloud.custom);
        assert.equal(modern.status, legacy.status);
        if (enabled && phase === 'ready' && connected === false) assert.equal(legacy.label, '监听已断开');
        if (enabled && phase === 'ready' && connected && sync === 'ok') assert.equal(modern.status, 'ok');
      }
    }
  }
});

test('P20 · directory searches preserve group order, collapse intent and bounded return positions', () => {
  const groups = ['new', 'middle', 'old'].map((key, i) => ({
    key, items: [{ id: i * 2 }, { id: i * 2 + 1 }],
  }));
  const rows = groups.flatMap(group => group.items);
  const keys = groups.map(group => group.key);
  for (const kept of subsets(rows)) for (const open of subsets(keys)) {
    const filtered = matchingDates(groups, new Set(kept.map(row => row.id)));
    assert.deepEqual(filtered.flatMap(group => group.items), kept);
    const saved = { open: new Set(open), visible: { new: 1, middle: 2, old: 99 } };
    const restored = restoreDates(filtered, saved);
    const expected = filtered.map(group => group.key).filter(key => open.includes(key));
    if (!expected.length && open.length && kept.length) expected.push(filtered[0].key);
    assert.deepEqual([...restored.open], expected);
    for (const group of filtered) {
      const key = group.key;
      assert.equal(restored.visible[key], open.includes(key) ? Math.min(saved.visible[key], group.items.length) : undefined);
      if (group.items.length === 2) assert.equal(group, groups[keys.indexOf(key)]);
    }
    assert.deepEqual([...saved.open], open);
  }
});

test('P21 · late directory results cannot replace newer data or cross a logout boundary', async () => {
  for (const cancelled of subsets([0, 1, 2])) for (const logout of bits) for (const oldFirst of bits) {
    let now = 0;
    const cache = new DirectoryCache({ now: () => now });
    const old = Promise.withResolvers(), fresh = Promise.withResolvers();
    const callers = [0, 1, 2].map(() => new AbortController());
    const requests = [];
    const oldResults = Promise.allSettled(callers.map(c => cache.load('domains', 5, signal => {
      requests.push(signal);
      return old.promise; // Simulate a fetch that ignores abort.
    }, c.signal)));
    assert.equal(requests.length, 1);
    for (const i of cancelled) callers[i].abort();
    assert.equal(requests[0].aborted, cancelled.length === callers.length);
    if (logout) cache.clearAll();
    else cache.invalidate();
    const current = cache.load('domains', 5, () => fresh.promise);
    if (oldFirst) {
      old.resolve('old');
      await oldResults;
      assert.equal(cache.peek('domains'), undefined);
      const follower = cache.load('domains', 5, () => assert.fail('old cleanup lost the new flight'));
      fresh.resolve('current');
      assert.equal(await follower, 'current');
    } else {
      fresh.resolve('current');
      await current;
      old.resolve('old');
    }
    for (const [i, result] of (await oldResults).entries()) {
      if (logout || cancelled.includes(i)) assert.equal(result.reason.name, 'AbortError');
      else assert.equal(result.value, 'old');
    }
    assert.equal(await current, 'current');
    now = 4;
    assert.equal(cache.peek('domains'), 'current');
    now = 5;
    assert.equal(cache.peek('domains'), undefined);
  }
});

test('P22 · OTP exposure follows both server clocks, redaction and recipient identity', () => {
  const limit = 300_000;
  const record = { alias_id: 1, account_id: 5, message_id: 7, is_vaulted: false, address: '收件箱@box.test',
    sender: 'GitHub １２３４５６', note: '收件箱@box.test 123456', subject: '登录 1-2-3-4-5-6', otp: '123456' };
  const parse = (items, clock) => parseArrivals({ items, more: false, server_ms: server }, clock).rows;
  for (const skew of [-3_600_000, 0, 3_600_000]) for (const r of [-limit-1, -limit, 0, limit-1, limit, limit+1]) {
    for (const a of [0, limit-1, limit, limit+1]) {
      const row = { ...record, received_ms: server - r, archived_ms: server - a };
      const now = server + skew;
      const [out, next] = parse([row, { ...row, alias_id: 2, address: 'other@box.test' }], now);
      assert.notEqual(out.id, next.id);
      assert.throws(() => parse([row, row], now), /通知重复/);
      assert.equal(out.otp, r >= -limit && r < limit && a < limit ? record.otp : '');
      assert.equal(out.expiresAt - now, limit - Math.max(r, a));
      assert.equal(out.sender, 'GitHub ••••');
      assert.equal(out.note, '••• ••••');
      assert.equal(out.subject, '登录 ••••');
      assert.ok(!out.maskedAddress.includes('@'));
      const code = codeOnly(out);
      for (const field of ['sender', 'subject', 'archivedMs']) assert.ok(!Object.hasOwn(code, field));
    }
  }
});

test('local sender marks respect full domain labels and keep sender addresses out of notifications', () => {
  const item = { alias_id: 1, account_id: 5, message_id: 7, is_vaulted: false, address: 'inbox@box.test',
    received_ms: server, archived_ms: server, note: '', subject: '', otp: '' };
  for (const [sender, brand] of [
    ['"ChatGPT" <noreply@tm.openai.com>', 'openai'],
    ['登录验证 <news@EMAIL.CHATGPT.COM>', 'openai'],
    ['OpenAI', 'openai'],
    ['noreply_at_tm_openai_com_abc@icloud.com', 'openai'],
    ['GitHub <test_at_github_com_demo1234567890_q7k8s9w0@icloud.com>', 'github'],
    ['ChatGPT <test_at_tm_openai_com_demo1234567890_k76y9y1a@icloud.com>', 'openai'],
    ['OpenCode Console', 'other'],
    ['OpenCode', 'other'],
    ['GitHub <user_at_github_com_invalid_org_demo1234567890_q7k8s9w0@icloud.com>', 'other'],
    ['OpenCode Console <test_at_console_opencode_ai_demo1234567890_az8pq10z@evil.test>', 'other'],
    ['ChatGPT <relay@privaterelay.appleid.com>', 'openai'],
    ['Anthropic <notice@mail.anthropic.com>', 'anthropic'],
    ['Claude Team <updates@mail.anthropic.com>', 'claude'],
    ['Claude <news@anthropic.com>', 'claude'],
    ['The Claude Team', 'claude'],
    ['news@claude.ai', 'claude'],
    ['team_at_news_claude_com_demo_abcdef12@icloud.com', 'claude'],
    ['Claude Team <hello_at_mail_anthropic_com_demo_0000abcd@icloud.com>', 'claude'],
    ['alert_at_account_meta_com_demo_1234abcd@icloud.com', 'meta'],
    ['notice@account.meta.com', 'meta'],
    ['alerts@facebookmail.com', 'facebook'],
    ['updates_at_mail_instagram_com_demo_abcde123@icloud.com', 'instagram'],
    ['Claude Team <alerts@anthropic.com.invalid>', 'other'],
    ['Meta <alerts_at_account_meta_com_abc_12345678@untrusted.test>', 'other'],
    ['Meta <notice_at_account_meta_com_invalid_org_demo_1234abcd@icloud.com>', 'other'],
    ['Meta <alerts_at_notmeta_com_demo_1234abcd@icloud.com>', 'other'],
    ['GitHub <noreply@github.com>', 'github'],
    ['Google Calendar <noreply@calendar.google.com>', 'calendar'],
    ['账号 <security@accountprotection.microsoft.com>', 'microsoft'],
    ['OpenAI <notice@notopenai.com>', 'other'],
    ['ChatGPT <notice@openai.com.example.org>', 'other'],
    ['ChatGPT <notice@openai.com>, notice@other.test', 'other'],
    ['Google <user@gmail.com>', 'other'],
  ]) {
    const [row] = parseArrivals({ items: [{ ...item, sender }], more: false, server_ms: server }, server).rows;
    assert.equal(row.brand, brand, sender);
    if (brand !== 'other') assert.equal(row.senderDomain, undefined);
    if (sender.startsWith('"ChatGPT"')) assert.equal(row.sender, 'ChatGPT');
    assert.doesNotMatch(row.sender, /@/);
    assert.ok(!Object.hasOwn(codeOnly(row), 'brand'));
    assert.ok(!Object.hasOwn(codeOnly(row), 'senderDomain'));
  }
});

test('sender icons use only the normalized sender domain, never local parts or relay tokens', () => {
  for (const email of [
    'private+code@NEWS.MAIL-DEMO.DEV', 'private_at_news_mail-demo_dev@icloud.com',
    'private_at_news_mail-demo_dev_alias_abcd1234@icloud.com',
    'private_at_news_mail-demo_dev_demo1234567890_q7k8s9w0@icloud.com',
    'private_at_news.mail-demo.dev_abcd1234@privaterelay.appleid.com',
  ]) {
    const sender = 'Notice <' + email + '>';
    const item = { alias_id: 1, account_id: 1, message_id: 2, is_vaulted: false, address: 'inbox@box.test',
      received_ms: server, archived_ms: server, note: '', subject: '', otp: '', sender };
    const [row] = parseArrivals({ items: [item], more: false, server_ms: server }, server).rows;
    assert.equal(row.senderDomain, 'news.mail-demo.dev');
    assert.doesNotMatch(JSON.stringify(row), /private|alias_abcd1234/);
    assert.ok(!Object.hasOwn(codeOnly(row), 'senderDomain'));
  }
  for (const email of [
    undefined, '', 'Unknown', 'private@icloud.com', 'private@privaterelay.appleid.com',
    'private_at_unknown_domain_token@icloud.com', 'local@foo.com/path', 'one@a.com,two@b.com',
    'private@127.0.0.1', 'private@demo.test', 'private@host.internal', 'private@-bad.com',
    'private_at_gmail_com_abc01234@icloud.com', 'private@qq.com', 'private@hotmail.com',
    'private_at_console_opencode_ai_demo1234567890_az8pq10@icloud.com',
    'private_at_github_com_demo1234567890_q7k8s9w0@icloud.com',
    'private@news.openai.com', 'private_at_mail_anthropic_com_alias_01234567@icloud.com',
  ]) assert.equal(senderIconDomain(email), undefined, email);
});

test('direct and iCloud-forwarded console mail use the same dynamic icon without a local brand', () => {
  for (const email of [
    'private@console.opencode.ai',
    'private_at_console_opencode_ai_demo1234567890_az8pq10z@icloud.com',
    'private_at_console.opencode.ai_demo1234567890_az8pq10z@privaterelay.appleid.com',
  ]) {
    assert.equal(senderIconDomain(email), 'console.opencode.ai');
    const item = { alias_id: 1, account_id: 1, message_id: 2, is_vaulted: false, address: 'inbox@box.test',
      received_ms: server, archived_ms: server, note: '', subject: '', otp: '', sender: 'OpenCode Console <' + email + '>' };
    const [row] = parseArrivals({ items: [item], more: false, server_ms: server }, server).rows;
    assert.equal(row.brand, 'other');
    assert.equal(row.senderDomain, 'console.opencode.ai');
    assert.doesNotMatch(JSON.stringify(row), /private|demo1234567890|az8pq10z/);
    assert.ok(!Object.hasOwn(codeOnly(row), 'senderDomain'));
  }
});

test('P23 · notification redactions always replace stale fields even on partial snapshots', () => {
  const entries = [5, 4, 3, 2, 1].map(n => ({ id: '1:' + n, archivedMs: n, messageId: n,
    expiresAt: n, subject: 'notice', otp: n > 2 ? '123456' : '' }));
  for (const previous of subsets(entries)) for (const incoming of subsets(entries)) for (const partial of bits) {
    const redacted = incoming.map(row => ({ ...row, subject: '', otp: '' }));
    const result = mergeNotificationHistory(previous, redacted, partial, 2);
    const expected = entries.filter(row => incoming.includes(row) ||
      (previous.includes(row) && (partial || row.expiresAt <= 2)));
    assert.deepEqual(result.map(r => r.id), expected.map(r => r.id));
    for (const [i, row] of expected.entries()) {
      if (incoming.includes(row)) assert.deepEqual(result[i], { ...row, otp: '', subject: '' });
      else assert.equal(result[i], row);
    }
    assert.equal(mergeNotificationHistory(result, redacted, partial, 2), result);
  }
});

test('P24 · list rows keep identity through reorders unless visible or nested fields changed', () => {
  const before = [1, 2, 3, 4].map(id => ({ id, tags: ['中文', { unread: 1 }] }));
  for (const kept of subsets(before)) for (const edits of subsets(kept)) for (const reverse of bits) {
    const order = reverse ? kept.toReversed() : kept;
    const next = order.map(row => ({ tags: ['中文', { unread: edits.includes(row) ? 2 : 1 }], id: row.id }));
    const result = reconcileAliasItems(before, next);
    assert.deepEqual(result, next);
    for (const [i, row] of order.entries()) assert.equal(result[i], edits.includes(row) ? next[i] : row);
    assert.equal(result === before, kept.length === before.length && !edits.length && !reverse);
    assert.equal(reconcileAliasItems(result, structuredClone(next)), result);
  }
});

test('P25 · SSE timing rejects implausible clocks and is independent of client clock offset', () => {
  for (const rtt of [-1, 0, 1, 100, 3000, 3001]) for (const offset of [-7200000, 0, 7200000]) {
    const start = server - offset - rtt / 2;
    const estimate = computeClockEstimate(server, start, start + rtt);
    const trusted = rtt >= 0 && rtt <= 3000;
    if (!trusted) assert.equal(estimate, null);
    else assert.deepEqual(estimate, { offsetMs: offset, rttMs: rtt });
    for (const age of [-1, 0, 1, 4999]) {
      const elapsed = estimateSseTransitMs(server - age, server - offset, estimate);
      assert.equal(elapsed, trusted && age >= 0 ? age : null);
    }
  }
});

// Enumerate fixed-length event streams. Repeated callbacks represent React
// effect cleanup replay, and event IDs may reappear after queue eviction.
function* streams(events, length) {
  if (!length) { yield []; return; }
  for (const prefix of streams(events, length - 1)) for (const event of events) yield [...prefix, event];
}

test('P26 · pending SSE renders retain the first observation until eviction', () => {
  for (const size of [0, 1, 2, 3]) for (const ids of streams([1, 2, 3], 6)) {
    const actual = new Map(), expected = [];
    for (const [receivedPerfMs, msgId] of ids.entries()) {
      const entry = { msgId, receivedPerfMs };
      enqueuePendingSseRender(actual, entry, size);
      if (!expected.some(row => row.msgId === msgId)) expected.push(entry);
      if (expected.length > size) expected.shift();
      assert.deepEqual([...actual.values()], expected);
    }
  }
});

test('P27 · repeated subscriptions and stale cleanups share exactly one active motion listener', () => {
  for (const ops of streams(['join', 'oldest', 'newest', 'repeat'], 6)) {
    const handlers = new Set(), queue = [];
    const subscribe = sharedSignal(cb => { handlers.add(cb); return () => handlers.delete(cb); });
    let calls = 0, last;
    const callback = () => calls++;
    for (const op of ops) {
      if (op === 'join') queue.push(subscribe(callback));
      else if (op === 'repeat') last?.();
      else if (queue.length) {
        last = op === 'oldest' ? queue.shift() : queue.pop();
        last();
      }
      assert.equal(handlers.size, Number(queue.length > 0));
      calls = 0;
      for (const handler of handlers) handler();
      assert.equal(calls, queue.length);
    }
    for (const stop of queue) stop();
    assert.equal(handlers.size, 0);
  }
});

test('P28 · refresh bursts retain the latest signal without overlap or work after disposal', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  for (const ops of streams(['signal', 'tick', 'success', 'failure', 'dispose'], 5)) {
    let demand = 0, seen = 0, started = -Infinity, disposed = false, flight;
    const starts = [];
    const queue = createMailRefresh(() => {
      // Record violations outside the callback because load errors are swallowed.
      starts.push({ disposed, busy: !!flight, delta: Date.now() - started, changed: demand !== seen });
      seen = demand;
      started = Date.now();
      flight = Promise.withResolvers();
      return flight.promise;
    });
    for (const op of [...ops, 'success', 'tick', 'success', 'tick']) {
      if (op === 'signal') {
        demand++;
        for (let i = 0; i < 8; i++) queue.schedule();
        t.mock.timers.tick(100);
      } else if (op === 'tick') {
        t.mock.timers.tick(500);
      } else if (op === 'dispose') {
        disposed = true;
        queue.dispose();
      } else if (flight) {
        if (op === 'failure') flight.reject(new Error('test rejection'));
        else flight.resolve();
        flight = undefined;
      }
      await Promise.resolve();
    }
    if (!disposed) assert.equal(seen, demand, ops.join('/'));
    for (const start of starts) {
      assert.ok(start.changed && !start.disposed && !start.busy && start.delta >= 500, ops.join('/'));
    }
    queue.dispose();
  }
});

test('P29 · mixed archive precision never cycles and equal numeric times defer to both IDs', () => {
  const a = { ...delivery, id: 1, archived_ns: '1700000000000000002' };
  const b = { ...delivery, id: 3, archived_ns: '1700000000000000001' };
  const c = { ...delivery, id: 2, archived_ns: undefined };
  // Old comparator reported a > b > c > a. Rotating that page hid the inversion.
  assert.ok(newerThan(a, b) && newerThan(b, c) && !newerThan(c, a));
  assert.deepEqual(parseHistory(page([a, b, c]), allMail).items, [a, b, c]);
  for (const rotation of [[b, c, a], [c, a, b]]) assert.throws(() => parseHistory(page(rotation), allMail));
  assert.equal(boundaryMail([a, b, c], c, -1), b);
  const cases = [];
  for (const [rank, archived_ns] of [
    [0, undefined], [0, delivery.archived_ns], [0, '0' + delivery.archived_ns],
    [1, b.archived_ns], [2, a.archived_ns], [3, undefined],
  ]) {
    for (const id of [1, 2, 3]) for (const alias_id of [1, 2]) {
      const archived_ms = rank === 3 ? server + 1 : server;
      // Ranks are predefined fixture order, using only small integers.
      cases.push({ row: { ...delivery, archived_ms, archived_ns, id, alias_id }, index: rank * 6 + id * 2 + alias_id });
    }
  }
  for (const x of cases) for (const y of cases) {
    const xy = newerThan(x.row, y.row);
    assert.equal(xy, x.index > y.index);
    for (const z of cases) {
      if (xy && newerThan(y.row, z.row)) assert.ok(newerThan(x.row, z.row));
    }
  }
});

test('P30 · nanoseconds must arrive losslessly or be omitted for legacy archives', () => {
  for (const archived_ns of [1, 1700000000000000001n, Number(delivery.archived_ns), [1], null, '', '1.5', '1'.repeat(21)]) {
    assert.throws(() => parseHistory(page([{ ...delivery, archived_ns }]), allMail), /收件列表数据异常/);
  }
  const legacy = [3, 2, 1].map(id => ({ ...delivery, id, archived_ns: undefined }));
  assert.deepEqual(parseHistory(page(legacy), allMail).items, legacy);
});
