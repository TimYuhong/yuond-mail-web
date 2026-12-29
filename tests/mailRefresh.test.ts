import assert from 'node:assert/strict';
import test from 'node:test';
import { createMailRefresh } from '../src/lib/mailRefresh.ts';

test('continuous SSE invalidations are bounded and retain one trailing refresh', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const times: number[] = [];
  const queue = createMailRefresh(async () => { times.push(Date.now()); });
  for (let elapsed = 0; elapsed < 5_000; elapsed += 10) {
    for (let i = 0; i < 20; ++i) queue.schedule();
    t.mock.timers.tick(10);
    await Promise.resolve();
  }
  assert.equal(times.length, 10);
  assert.equal(times[0], 100);
  assert.ok(times.slice(1).every((ms, i) => ms - times[i] >= 500));
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.equal(times.length, 11);
  t.mock.timers.tick(60_000);
  assert.equal(times.length, 11);
  queue.dispose();
});

test('slow request serializes bursts, even after a rejected request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  let reject!: (reason: Error) => void;
  const blocked = new Promise<void>((_, fail) => { reject = fail; });
  let calls = 0;
  const queue = createMailRefresh(() => ++calls === 1 ? blocked : Promise.resolve());
  queue.schedule();
  t.mock.timers.tick(100);
  for (let i = 0; i < 10_000; ++i) queue.schedule();
  t.mock.timers.tick(2_000);
  assert.equal(calls, 1);
  reject(new Error('transient'));
  await Promise.resolve();
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  await Promise.resolve();
  queue.schedule();
  queue.dispose();
  t.mock.timers.tick(10_000);
  assert.equal(calls, 2);
});

test('view disposal suppresses trailing work while a request completes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  const queue = createMailRefresh(() => { calls++; return blocked; });
  queue.schedule();
  t.mock.timers.tick(100);
  queue.schedule();
  queue.dispose();
  finish();
  await Promise.resolve();
  queue.schedule();
  t.mock.timers.tick(60_000);
  assert.equal(calls, 1);
});
