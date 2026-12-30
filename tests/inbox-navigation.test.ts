import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adjacentCursors, boundaryMail, resumeMail, readHistoryPage, type InboxItem, type HistoryPage,
} from '../src/lib/inboxHistory.ts';

const pivot: InboxItem = {
  alias_id: 4, account_id: 3, id: 21, address: 'news@example.test', is_vaulted: false,
  from: '测试', subject: '测试', received_at: '2026-12-30T11:14:00Z',
  archived_ms: 1798633801000, archived_ns: '1798633801000000100', unread: false,
};

test('forward and backward navigation do not mutate the committed page or cycle over a stale cursor', () => {
  const pin = ['first'];
  const second = adjacentCursors(pin, 'next', 1);
  assert.deepEqual(pin, ['first']);
  assert.deepEqual(second, ['first', 'next']);
  assert.deepEqual(adjacentCursors(second!, null, -1), pin);
  assert.equal(adjacentCursors(pin, 'first', 1), null);
  assert.equal(adjacentCursors(pin, null, -1), null);
  assert.equal(adjacentCursors(second!, null, 1), null);
});

test('boundary navigation skips overlapping deliveries when the open letter leaves unread results', () => {
  const newer = { ...pivot, alias_id: 5, unread: true };
  const older = { ...pivot, alias_id: 3, unread: true };
  const oldest = { ...pivot, alias_id: 2, unread: true };
  assert.equal(boundaryMail([newer, older, oldest], pivot, -1), newer);
  assert.equal(boundaryMail([newer, older, oldest], pivot, 1), older);
  assert.equal(boundaryMail([newer, pivot, older], pivot, 1), older);
  assert.equal(boundaryMail([pivot, older], pivot, -1), undefined);
  assert.equal(boundaryMail([], pivot, 1), undefined);
});

test('returning reselects only a still-readable, already-read delivery in the same mailbox scope', () => {
  const saved = { id: 21, account_id: 3, alias_id: 4, is_vaulted: false };
  assert.equal(resumeMail([pivot], saved), pivot);
  assert.equal(resumeMail([pivot]), null);
  assert.equal(resumeMail([], saved), null);
  for (const change of [{ alias_id: 5 }, { id: 20 }, { is_vaulted: true }, { account_id: 4 }, { unread: true }]) {
    assert.equal(resumeMail([{ ...pivot, ...change }], saved), null);
  }
});

test('a timed-out page aborts its transport and cannot commit after a retry', async () => {
  const owner = new AbortController();
  let child: AbortSignal | undefined;
  let release!: (result: HistoryPage) => void;
  const empty = { items: [], next_cursor: null, first_cursor: null };
  const committed: HistoryPage[] = [];
  const delayed = readHistoryPage(owner.signal, signal => {
    child = signal;
    return new Promise(resolve => { release = resolve; });
  }, 10).then(page => committed.push(page));
  await assert.rejects(delayed, { name: 'TimeoutError' });
  assert.equal(child?.aborted, true);
  assert.equal(owner.signal.aborted, false);
  await readHistoryPage(owner.signal, async () => empty).then(page => committed.push(page));
  release({ ...empty, first_cursor: 'pin', items: [pivot] });
  await Promise.resolve();
  assert.deepEqual(committed, [empty]);
});

test('switching filters cancels pending page reads even if the transport never settles', async () => {
  const owner = new AbortController();
  const pending = readHistoryPage(owner.signal, () => new Promise(() => {}));
  owner.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(readHistoryPage(owner.signal, () => assert.fail('should not start')), { name: 'AbortError' });
});
