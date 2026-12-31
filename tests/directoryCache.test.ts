import assert from 'node:assert/strict';
import test from 'node:test';
import { DirectoryCache } from '../src/lib/directoryCache.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
}

test('实时列表只保留最后一页，手动刷新跳过旧值，断线后旧请求不能回填', async () => {
  const cache = new DirectoryCache({ singlePage: true });
  let calls = 0;
  const read = async () => ++calls;
  await cache.load('all', 4000, read);
  await cache.load('all', 4000, read);
  assert.equal(calls, 1);
  const refreshed = cache.load('all', 4000, read, undefined, true);
  assert.equal(await cache.load('all', 4000, read), 2);
  assert.equal(await refreshed, 2);
  await cache.load('icloud', 4000, read);
  assert.equal(cache.peek('all'), undefined);
  const gate = deferred<number>();
  const late = cache.load('all', 4000, () => gate.promise);
  cache.invalidate();
  gate.resolve(4);
  await late;
  assert.equal(cache.peek('all'), undefined);
  assert.equal(cache.peek('icloud'), undefined);
});

test('并发请求合并为一次底层拉取', async () => {
  const cache = new DirectoryCache();
  const gate = deferred<number>();
  let calls = 0;
  const fetcher = () => {
    calls += 1;
    return gate.promise;
  };

  const first = cache.load('accounts', 30_000, fetcher);
  const second = cache.load('accounts', 30_000, fetcher);
  assert.equal(calls, 1);

  gate.resolve(42);
  assert.deepEqual(await Promise.all([first, second]), [42, 42]);
  assert.equal(calls, 1);

  assert.equal(await cache.load('accounts', 30_000, fetcher), 42);
  assert.equal(calls, 1);
});

test('单订阅取消不影响其他订阅者，唯一订阅取消会中断底层请求', async () => {
  const cache = new DirectoryCache();
  const gate = deferred<string>();
  let underlying: AbortSignal | undefined;
  const fetcher = (signal: AbortSignal) => {
    underlying = signal;
    return gate.promise;
  };

  const a = new AbortController();
  const b = new AbortController();
  const first = cache.load('accounts', 30_000, fetcher, a.signal);
  const second = cache.load('accounts', 30_000, fetcher, b.signal);
  a.abort();
  await assert.rejects(first, isAbortError);
  assert.equal(underlying?.aborted, false);

  gate.resolve('ok');
  assert.equal(await second, 'ok');

  const soloGate = deferred<string>();
  let soloSignal: AbortSignal | undefined;
  const solo = new AbortController();
  const soloPromise = cache.load(
    'domains',
    5_000,
    (signal: AbortSignal) => {
      soloSignal = signal;
      return soloGate.promise;
    },
    solo.signal
  );
  solo.abort();
  await assert.rejects(soloPromise, isAbortError);
  assert.equal(soloSignal?.aborted, true);
});

test('缓存过期后会重新拉取', async () => {
  let now = 1_000;
  const cache = new DirectoryCache({ now: () => now });
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return calls;
  };

  assert.equal(await cache.load('domains', 5_000, fetcher), 1);
  now = 5_999;
  assert.equal(await cache.load('domains', 5_000, fetcher), 1);
  assert.equal(calls, 1);

  now = 6_000;
  assert.equal(await cache.load('domains', 5_000, fetcher), 2);
  assert.equal(calls, 2);
});

test('普通写入失效后旧响应仅返回原订阅者且不回填缓存', async () => {
  const cache = new DirectoryCache();
  const oldGate = deferred<string>();
  let oldSignal: AbortSignal | undefined;
  let calls = 0;
  const oldPromise = cache.load('accounts', 30_000, (signal: AbortSignal) => {
    oldSignal = signal;
    calls += 1;
    return oldGate.promise;
  });

  cache.invalidate();
  assert.equal(oldSignal?.aborted, false);
  const freshPromise = cache.load('accounts', 30_000, async () => {
    calls += 1;
    return 'fresh';
  });
  assert.equal(calls, 2);
  assert.equal(await freshPromise, 'fresh');

  oldGate.resolve('stale');
  assert.equal(await oldPromise, 'stale');

  const cached = await cache.load('accounts', 30_000, async () => {
    calls += 1;
    return 'unexpected';
  });
  assert.equal(cached, 'fresh');
  assert.equal(calls, 2);
});

test('会话切换/登出隔离会中断旧请求并防止旧响应污染新会话', async () => {
  const cache = new DirectoryCache();
  assert.equal(await cache.load('accounts', 30_000, async () => 'old-cached'), 'old-cached');

  const oldGate = deferred<string>();
  let oldSignal: AbortSignal | undefined;
  const oldPromise = cache.load('domains', 5_000, (signal: AbortSignal) => {
    oldSignal = signal;
    // 模拟忽略 abort 的旧请求，仍不得跨会话交付或回填。
    return oldGate.promise;
  });

  cache.clearAll();
  assert.equal(oldSignal?.aborted, true);

  const freshPromise = cache.load('domains', 5_000, async () => 'new-session');
  oldGate.resolve('old-session');

  await assert.rejects(oldPromise, isAbortError);
  assert.equal(await freshPromise, 'new-session');
  assert.equal(await cache.load('domains', 5_000, async () => 'unexpected'), 'new-session');
  const accounts = await cache.load('accounts', 30_000, async () => 'new-account');
  assert.equal(accounts, 'new-account');
});

test('peek 只读未过期缓存且不延长有效期、不跨失效/会话', async () => {
  let now = 1_000;
  const cache = new DirectoryCache({ now: () => now });
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return { id: 1, name: `cached-${calls}` };
  };

  assert.equal(cache.peek('accounts'), undefined);
  const inFlight = cache.load('accounts', 5_000, async () => {
    await Promise.resolve();
    return fetcher();
  });
  assert.equal(cache.peek('accounts'), undefined);
  assert.deepEqual(await inFlight, { id: 1, name: 'cached-1' });
  assert.deepEqual(cache.peek('accounts'), { id: 1, name: 'cached-1' });
  assert.equal(calls, 1);

  now = 5_999;
  assert.deepEqual(cache.peek('accounts'), { id: 1, name: 'cached-1' });
  now = 6_000;
  assert.equal(cache.peek('accounts'), undefined);

  assert.deepEqual(await cache.load('accounts', 5_000, fetcher), { id: 1, name: 'cached-2' });
  cache.invalidate();
  assert.equal(cache.peek('accounts'), undefined);

  await cache.load('accounts', 5_000, fetcher);
  cache.clearAll();
  assert.equal(cache.peek('accounts'), undefined);
});
