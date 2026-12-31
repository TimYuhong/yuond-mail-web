import assert from 'node:assert/strict';
import test from 'node:test';
import { createSenderIconFailures } from '../src/lib/senderIconFailures.ts';

test('icon misses expire independently and repeat rows do not defer a retry', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const cache = createSenderIconFailures();
  cache.record('one.test');
  t.mock.timers.tick(9000);
  cache.record('one.test');
  cache.record('two.test');
  assert.ok(cache.has('one.test'));
  assert.equal(cache.has('three.test'), false);
  t.mock.timers.tick(1000);
  assert.equal(cache.has('one.test'), false);
  assert.ok(cache.has('two.test'));
  t.mock.timers.tick(9000);
  assert.equal(cache.has('two.test'), false);
});

test('successful icons and the oldest excess misses stop suppressing requests', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const cache = createSenderIconFailures();
  cache.record('ok.test');
  cache.forget('ok.test');
  assert.equal(cache.has('ok.test'), false);
  for (let i = 0; i < 129; i++) cache.record(i + '.test');
  assert.equal(cache.has('0.test'), false);
  assert.ok(cache.has('1.test'));
  assert.ok(cache.has('128.test'));
  t.mock.timers.tick(10_000);
  assert.equal(cache.has('128.test'), false);
});
