import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceArrival, arrivalGroups, resumeArrival } from '../src/lib/notificationHistory.ts';

function mail(n: number, otp = '', alias = 1) {
  return {
    id: alias + ':' + n, messageId: n, aliasId: alias, accountId: 9,
    archivedMs: n, receivedMs: n, expiresAt: n + 300_000, address: 'example@mail.test',
    isVaulted: false, platform: 'Studio', sender: 'Studio', note: '', maskedAddress: 'ex•••le',
    subject: '登录 ••••', otp,
  };
}

test('the initial snapshot stays quiet and 1,000 subsequent batches use one pending target', () => {
  const first = mail(1, '13579');
  assert.equal(advanceArrival(null, [first]), null);
  let active = advanceArrival(null, [first], first);
  for (let i = 2; i <= 1001; i++) {
    const next = mail(i, '24680');
    active = advanceArrival(active, [next], next, { freezeArrival: true, count: 2 });
    assert.equal(active?.id, first.id);
    assert.equal(active.queued?.id, next.id);
    assert.ok(!('queued' in active.queued));
    assert.doesNotMatch(JSON.stringify(active), /13579|24680/);
  }
  assert.equal(active?.count, 2001);
  const released = resumeArrival(active, 2000);
  assert.equal(released?.id, '1:1001');
  assert.equal(released.count, 2001);
  assert.equal(released.queued, undefined);
  assert.equal(advanceArrival(released, [mail(1001, '24680')]), released);
  assert.equal(advanceArrival(released, []), null);
});

test('no replay after revoked or expired mail or a dismissed island', () => {
  const a = mail(1), b = mail(2);
  const active = advanceArrival(null, [a], a);
  const pinned = advanceArrival(active, [b, a], b, { freezeArrival: true });
  assert.equal(advanceArrival(pinned, [], undefined, { partial: true, freezeArrival: true }), pinned);
  assert.equal(resumeArrival(pinned, b.expiresAt)?.queued, undefined);
  assert.notEqual(resumeArrival(pinned, b.expiresAt)?.id, b.id);
  assert.equal(advanceArrival(pinned, [a], undefined, { freezeArrival: true })?.queued, undefined);
  assert.equal(advanceArrival(null, [a], a, { freezeArrival: true }), null);
  assert.equal(resumeArrival(null, 10), null);
});

test('mixed history preserves order, groups matching codes, and stores only IDs', () => {
  const a = mail(9, '13579'), b = mail(7, '24680'), c = mail(6, '23565', 2);
  const items = [a, mail(8), b, c, mail(5), mail(4), mail(3)];
  const result = arrivalGroups(items, [a, b, c, mail(2, '73109', 3)]);
  assert.deepEqual(result.map(group => group.ids), [['1:9', '1:7'], ['1:8'], ['2:6'], ['1:5'], ['3:2']]);
  assert.equal(result[1].notice, true);
  assert.doesNotMatch(JSON.stringify(result), /13579|24680|23565|73109|@mail.test/);
  assert.equal(arrivalGroups(items, []).length, 5);
});
