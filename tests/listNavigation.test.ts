import assert from 'node:assert/strict';
import test from 'node:test';
import { ListNavigation } from '../src/lib/listNavigation.ts';
import { DirectoryCache } from '../src/lib/directoryCache.ts';

test('list preparation coalesces the same path and releases superseded transitions', async () => {
  const nav = new ListNavigation();
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  let signal!: AbortSignal;
  nav.start('/aliases', s => { signal = s; return first.promise; });
  const old = nav.waitFor('/aliases');
  assert.ok(old);
  nav.start('/aliases', () => assert.fail('duplicate request'));
  assert.equal(nav.waitFor('/aliases'), old);
  assert.equal(nav.waitFor('/aliases?filter=unread'), undefined);

  nav.start('/vault', () => last.promise);
  const current = nav.waitFor('/vault');
  assert.ok(current);
  assert.equal(signal.aborted, true);
  await old;
  first.resolve();
  await first.promise;
  assert.equal(nav.waitFor('/vault'), current);
  last.resolve();
  await current;
  assert.equal(nav.waitFor('/vault'), undefined);
});

test('cancel on invalidation or logout prevents late cache insertion', async () => {
  const nav = new ListNavigation();
  const cache = new DirectoryCache();
  const network = Promise.withResolvers<string>();
  let signal!: AbortSignal;
  nav.start('/vault', s => cache.load('vault', 4000, inner => {
    signal = inner;
    return network.promise;
  }, s));
  const wait = nav.waitFor('/vault');
  nav.cancel();
  await wait;
  assert.equal(signal.aborted, true);
  network.resolve('old');
  await network.promise;
  assert.equal(cache.peek('vault'), undefined);
  assert.equal(nav.waitFor('/vault'), undefined);
});

test('a slow page can subscribe to the same read after the visual hold ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const nav = new ListNavigation();
  const cache = new DirectoryCache();
  const network = Promise.withResolvers<string>();
  const read = (signal?: AbortSignal) => cache.load('aliases', 4000, () => network.promise, signal);
  nav.start('/aliases', read);
  const hold = nav.waitFor('/aliases');
  t.mock.timers.tick(349);
  assert.ok(nav.waitFor('/aliases'));
  t.mock.timers.tick(1);
  await hold;
  assert.equal(nav.waitFor('/aliases'), undefined);
  const mounted = cache.load('aliases', 4000, () => assert.fail('second request'));
  nav.cancel();
  network.resolve('new');
  assert.equal(await mounted, 'new');
  assert.equal(cache.peek('aliases'), 'new');
  cache.clearAll();
});

test('a failed preparation releases the normal page error and retry path', async () => {
  const nav = new ListNavigation();
  nav.start('/vault', async () => { throw Error('offline'); });
  await nav.waitFor('/vault');
  assert.equal(nav.waitFor('/vault'), undefined);
});
