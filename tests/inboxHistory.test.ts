import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allMail, historyQuery, messageKey, newerThan, parseHistory, pinFirst, type InboxItem,
} from '../src/lib/inboxHistory.ts';

const first: InboxItem = {
  alias_id: 2, account_id: 11, id: 55, address: 'demo+tag@example.test',
  is_vaulted: false, from: 'Studio', subject: 'test', received_at: '2026-12-30T12:30:01Z',
  archived_ms: 1798633801000, archived_ns: '1798633801000000100', unread: true,
};

test('first cursor pins the visible start, not the next page or new arrivals', () => {
  const second = { ...first, alias_id: 1 };
  const page = parseHistory({ items: [first, second], first_cursor: 'iA==', next_cursor: 'nB==' }, allMail, 2);
  assert.notEqual(messageKey(first), messageKey(second));
  const root = pinFirst([null], page);
  assert.deepEqual(root, ['iA==']);
  const stack = [...root, page.next_cursor];
  assert.equal(pinFirst(stack, { ...page, first_cursor: 'iC==' }), stack);
  assert.deepEqual(pinFirst([null], { items: [], first_cursor: null, next_cursor: null }), [null]);
});

test('compare full archive timestamps and both identity fields, including an empty mailbox', () => {
  assert.equal(newerThan(first, first), false);
  assert.equal(newerThan(undefined, first), false);
  assert.equal(newerThan(first, undefined), true);
  assert.ok(newerThan({ ...first, id: 1, archived_ns: '1798633801000000101' }, first));
  assert.ok(!newerThan({ ...first, id: 77, archived_ns: '1798633801000000099' }, first));
  assert.ok(newerThan({ ...first, alias_id: 3 }, first));
  assert.ok(newerThan({ ...first, id: 56, alias_id: 1 }, first));
});

test('an arrival check stays inside the selected scope and above the pinned message', () => {
  const filter = { ...allMail, scope: 'vault', state: 'unread', accountId: 11, q: ' 发票 + 30% ' } as const;
  const params = new URLSearchParams(historyQuery(filter, null, 1, 'iABC='));
  assert.deepEqual(Object.fromEntries(params), {
    scope: 'vault', state: 'unread', account_id: '11', limit: '1', after: 'iABC=', q: '发票 + 30%',
  });
  assert.equal(new URLSearchParams(historyQuery(allMail, 'nXYZ=')).get('cursor'), 'nXYZ=');
});

test('reject duplicate, unordered, malformed or out-of-scope deliveries', () => {
  const data = { items: [first], first_cursor: 'iA==', next_cursor: null };
  for (const bad of [null, {}, { ...data, first_cursor: null }, { ...data, next_cursor: 'nA' },
    { ...data, items: [first, first] }, { ...data, items: [{ ...first, id: 0 }] },
    { ...data, items: [first, { ...first, id: 80 }] }]) {
    assert.throws(() => parseHistory(bad, allMail));
  }
  assert.throws(() => parseHistory(data, { ...allMail, scope: 'vault' }));
  assert.throws(() => parseHistory(data, { ...allMail, state: 'read' }));
  assert.throws(() => parseHistory(data, { ...allMail, accountId: 12 }));
});
