import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createUnreadRefresh } from '../src/lib/mailRefresh.ts';
import { createArrivalWindow, watchArrival } from '../src/lib/notificationHistory.ts';
import { createVaultScope, sameVaultUnread, summarizeVaultUnread } from '../src/lib/vaultUnread.ts';
import type { VaultItem } from '../src/lib/types.ts';

function row(messageId: number, archivedMs = messageId, alias = 1) {
  return { id: alias + ':' + messageId, messageId, archivedMs, expiresAt: 300_000 };
}

test('live pushes, reconnect and foreground snapshots announce each delivery once, including late commits', () => {
  const observe = createArrivalWindow();
  const old = row(10), live = row(14), late = row(12), alias = row(14, 14, 2);
  assert.equal(observe([old], false, 15).count, 0);
  assert.equal(observe([live, old], true, 16).newest, live);
  assert.equal(observe([live, late, old], false, 17).newest, late);
  assert.equal(observe([alias, live, late], true, 18).newest, alias);
  for (let i = 0; i < 1000; i++) {
    assert.deepEqual(observe([alias, live, late, old], true, 19), { newest: undefined, count: 0 });
  }
  assert.equal(observe([row(9)], true, 20).count, 0);
  assert.equal(observe([row(20)], true, 300_000).count, 0);
});

test('bounded deduplication never replays evicted history or counts login history as a burst', () => {
  const observe = createArrivalWindow();
  assert.equal(observe([row(3), row(2), row(1)], true, 10).count, 1);
  for (let i = 4; i < 1100; i++) assert.equal(observe([row(i)], true, 2000).count, 1);
  assert.equal(observe([row(5), row(4)], true, 3000).count, 0);
  assert.equal(observe([row(1200), row(1101)], true, 3001).count, 2);
});

test('background time does not consume the 6.5s display budget or extend absolute expiry', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const page = Object.assign(new EventTarget(), { hidden: false });
  const hide = (hidden: boolean) => {
    page.hidden = hidden;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  let dismissed = 0;
  const stop = watchArrival(page, 6500, 300_000, () => dismissed++, Date.now);
  t.mock.timers.tick(2000);
  hide(true);
  t.mock.timers.tick(30_000);
  hide(false);
  t.mock.timers.tick(4499);
  assert.equal(dismissed, 0);
  t.mock.timers.tick(1);
  assert.equal(dismissed, 1);
  stop();
  hide(true);
  const cancel = watchArrival(page, 6500, Date.now() + 1000, () => dismissed++, Date.now);
  t.mock.timers.tick(1100);
  hide(false);
  assert.equal(dismissed, 2);
  cancel();
  hide(true);
  hide(false);
  t.mock.timers.tick(20_000);
  assert.equal(dismissed, 2);
});

test('an invalidated summary cannot overwrite a newer flag change and a burst costs one trailing read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers<number>();
  const output: number[] = [];
  let calls = 0;
  const queue = createUnreadRefresh(async () => ++calls === 1 ? first.promise : 4, n => output.push(n), () => true);
  const running = queue.refresh();
  for (let i = 0; i < 1000; i++) queue.schedule();
  first.resolve(5);
  await running;
  assert.deepEqual(output, []);
  t.mock.timers.tick(180);
  await settle();
  t.mock.timers.tick(60_000);
  assert.equal(calls, 2);
  assert.deepEqual(output, [4]);
});

test('delivery bursts allow progress without overriding a concurrent read flag', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads = [1, 2, 0].map(() => Promise.withResolvers<number>());
  const output: number[] = [];
  let calls = 0;
  const queue = createUnreadRefresh(() => reads[calls++].promise, n => output.push(n), () => true);
  const first = queue.refresh();
  for (let i = 0; i < 50; i++) queue.schedule(true);
  reads[0].resolve(1);
  await first;
  assert.deepEqual(output, [1]);
  t.mock.timers.tick(180);
  queue.schedule();
  queue.schedule(true);
  reads[1].resolve(2);
  await settle();
  assert.deepEqual(output, [1]);
  t.mock.timers.tick(180);
  reads[2].resolve(0);
  await settle();
  assert.deepEqual(output, [1, 0]);
  assert.equal(calls, 3);
});

test('stalled reads abort, retries stop after two attempts, and the next signal recovers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const output: number[] = [];
  let transport!: AbortSignal;
  const queue = createUnreadRefresh(async signal => {
    if (++calls === 1) {
      transport = signal;
      return new Promise<number>(() => {});
    }
    if (calls < 4) throw new Error('temporary outage');
    return 1;
  }, n => output.push(n), () => true);
  const running = queue.refresh();
  t.mock.timers.tick(12_000);
  await running;
  assert.ok(transport.aborted);
  for (const delay of [1000, 2000, 60_000]) {
    t.mock.timers.tick(delay);
    await settle();
  }
  assert.equal(calls, 3);
  assert.deepEqual(output, []);
  queue.schedule();
  t.mock.timers.tick(180);
  await settle();
  assert.deepEqual(output, [1]);
});

test('session reset cancels unread work even if the old transport ignores cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers<number>();
  const output: number[] = [];
  let calls = 0;
  const queue = createUnreadRefresh(async () => ++calls === 1 ? first.promise : 0, n => output.push(n), () => true);
  const running = queue.refresh();
  queue.schedule();
  queue.reset();
  await queue.refresh();
  first.resolve(7);
  await running;
  t.mock.timers.tick(60_000);
  assert.equal(calls, 2);
  assert.deepEqual(output, [0]);
});

test('repeated vault snapshots skip renders only when every mailbox and owner count matches', () => {
  const a = { alias_id: 1, account_id: 4, unread: 1 } as VaultItem;
  const b = { alias_id: 2, account_id: 4, unread: 0 } as VaultItem;
  const first = summarizeVaultUnread([a, b]);
  assert.equal(sameVaultUnread(first, summarizeVaultUnread([b, a])), true);
  assert.equal(sameVaultUnread(first, summarizeVaultUnread([{ ...a, unread: 0 }, { ...b, unread: 1 }])), false);
  assert.equal(sameVaultUnread(first, summarizeVaultUnread([{ ...a, account_id: 5 }, b])), false);
  assert.equal(sameVaultUnread(first, summarizeVaultUnread([a, { ...b, alias_id: 3 }])), false);
  assert.equal(sameVaultUnread(null, first), false);
  assert.equal(sameVaultUnread(first, null), false);
});

test('vault delivery keeps history pinned while membership, owner or address changes reset it', () => {
  const changed = createVaultScope();
  const a = { alias_id: 1, address: 'a@example.test', account_id: 4, unread: 1 } as VaultItem;
  const b = { ...a, alias_id: 2, address: 'b@example.test' };
  assert.equal(changed([a, b]), false);
  assert.equal(changed([b, { ...a, unread: 2 }], true), false);
  assert.equal(changed([b, { ...a, account_id: 5 }]), true);
  assert.equal(changed([b, { ...a, account_id: 5, address: 'c@example.test' }]), true);
  assert.equal(changed([b]), true);
  assert.equal(changed([b, a]), true);
  assert.equal(changed(null, true), true);
  assert.equal(changed([a, b], true), true);
});
