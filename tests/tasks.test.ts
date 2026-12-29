import assert from 'node:assert/strict';
import test from 'node:test';
import { batchReceipt, clearTaskSession, getTasks, reserveBatch, startTask } from '../src/lib/tasks.ts';

test('batch receipts keep only addresses, including nested records from earlier servers', () => {
  const alias = { address: 'a@example.com', password: 'excluded', api_key: 'excluded' };
  for (const result of [{ aliases: [alias] }, { created: [{ alias, secret: 'excluded' }] }, { items: [alias] }]) {
    assert.deepEqual(batchReceipt(result), { addresses: [alias.address], count: 1 });
  }
});

test('missing or inconsistent receipt cannot confirm generation', () => {
  for (const data of [null, {}, { count: 0 }, { count: -1 }, { count: 2, aliases: [{}] }]) {
    assert.throws(() => batchReceipt(data));
  }
});

test('session reset discards late results, including address lists', () => {
  clearTaskSession();
  const finish = startTask('生成', 'A');
  clearTaskSession();
  startTask('检测', 'B');
  finish({ state: 'done', summary: '旧会话', addresses: ['a@example.com'] });
  assert.equal(getTasks().length, 1);
  assert.equal(getTasks()[0].subject, 'B');
  assert.equal(getTasks()[0].addresses, undefined);
});

test('completed history is bounded and ordered by most recent start', () => {
  clearTaskSession();
  for (let i = 0; i < 35; i++) {
    startTask('test', String(i))({ state: 'done', summary: 'ok' });
  }
  assert.equal(getTasks().length, 30);
  assert.equal(getTasks()[0].subject, '34');
  assert.equal(getTasks().at(-1)?.subject, '5');
  clearTaskSession();
});

test('only one outstanding batch per account, even across entry points', () => {
  clearTaskSession();
  const release = reserveBatch(1);
  assert.throws(() => reserveBatch(1), /已有生成任务/);
  reserveBatch(2)();
  clearTaskSession();
  const releaseNew = reserveBatch(1);
  release();
  assert.throws(() => reserveBatch(1));
  releaseNew();
  reserveBatch(1)();
});
