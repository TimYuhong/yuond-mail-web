import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeNotificationHistory, sameRecord } from '../src/lib/notificationHistory.ts';

function entry(id: number) {
  return { id: String(id), messageId: id, archivedMs: Math.floor(id / 2),
    subject: 'example', isVaulted: false, expiresAt: 10 };
}

test('1,000 snapshots retain unchanged rows and the 50 newest notifications in stable order', () => {
  const source = Array.from({ length: 75 }, (_, id) => entry(id));
  const before = mergeNotificationHistory([], source, false, 1);
  assert.deepEqual(before.map(item => item.messageId), Array.from({ length: 50 }, (_, i) => 74 - i));
  for (let i = 0; i < 1000; i++) {
    const next = mergeNotificationHistory(before, source.map(item => ({ ...item })), false, 2);
    assert.equal(next, before);
  }
  const after = mergeNotificationHistory(before, [entry(75)], true, 3);
  assert.equal(after[0].messageId, 75);
  assert.equal(after[1], before[0]);
  assert.equal(after.length, 50);
});

test('partial results retain missing rows, full snapshots remove missing in-window rows', () => {
  const list = [entry(2), { ...entry(1), subject: '', expiresAt: 1 }];
  assert.equal(mergeNotificationHistory(list, [], true, 1), list);
  assert.deepEqual(mergeNotificationHistory(list, [], false, 1), [list[1]]);
});

test('redacted or reclassified rows must replace earlier details', () => {
  const list = [entry(2), entry(1)];
  const next = mergeNotificationHistory(list, [{ ...entry(2), subject: '', isVaulted: true }], true, 2);
  assert.equal(next[0].subject, '');
  assert.equal(next[0].isVaulted, true);
  assert.equal(next[1], list[1]);
  assert.equal(sameRecord({ sender: 'example' }, {}), false);
  assert.equal(sameRecord({ sender: undefined }, { subject: undefined }), false);
});
