import assert from 'node:assert/strict';
import test from 'node:test';
import { groupAliasesByDate } from '../src/lib/format.ts';
import { matchingDates, restoreDates } from '../src/lib/mailboxDirectory.ts';

const aliases = Array.from({ length: 1000 }, (_, id) => ({
  id, account_id: 7, address: 'item' + id + '@example.test', label: '', enabled: true, last_sync_status: 'ok',
  created_at: id === 999 ? null : '2026-12-' + (10 + id % 10) + 'T16:30:00Z',
}));
const groups = groupAliasesByDate(aliases);

test('mailbox date filters keep Shanghai dates, order, and missing dates without modifying original buckets', () => {
  const matches = aliases.filter(item => item.id % 3 === 0);
  assert.deepEqual(matchingDates(groups, new Set(matches.map(item => item.id))), groupAliasesByDate(matches));
  assert.deepEqual(matchingDates(groups, new Set()), []);
  const complete = matchingDates(groups, new Set(aliases.map(item => item.id)));
  assert.ok(complete.every((group, index) => group === groups[index]));
  assert.equal(complete[0].key, '2026-12-20');
  assert.equal(complete.at(-1)?.key, 'unknown');
  assert.equal(groups.flatMap(group => group.items).length, aliases.length);
});

test('clearing combined filters restores expanded dates and prior batches, bounded by incoming data', () => {
  const [a, b, c] = groups;
  const saved = {
    open: new Set([a.key, b.key, c.key]),
    visible: { [a.key]: 70, [b.key]: 40, [c.key]: 30 },
  };
  const restored = restoreDates([a, { ...b, items: b.items.slice(0, 11) }], saved);
  assert.deepEqual(restored.open, new Set([a.key, b.key]));
  assert.deepEqual(restored.visible, { [a.key]: 70, [b.key]: 11 });
  assert.equal(saved.visible[b.key], 40);
});

test('deliberate collapse survives search, but removed dates fall back to the newest remaining date', () => {
  const collapsed = { open: new Set<string>(), visible: {} };
  assert.deepEqual(restoreDates(groups, collapsed), collapsed);
  const removed = { open: new Set(['old']), visible: { old: 10 } };
  assert.deepEqual(restoreDates(groups, removed), { open: new Set([groups[0].key]), visible: {} });
  assert.deepEqual(restoreDates([], removed), collapsed);
});
