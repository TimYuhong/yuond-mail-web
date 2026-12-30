import test from 'node:test';
import assert from 'node:assert/strict';
import { MailContentCache, type CachedMailContent } from '../src/lib/mailCache.ts';

const address = 'team@example.invalid';
function mail(text: string): CachedMailContent {
  return {
    detail: {
      id: 1, alias_id: 1, address, subject: 'Example', from: 'test@example.invalid', to: address,
      received_at: '2026-01-01', otp: '', has_html: false, text, attachments: [], html_url: '',
    },
    html: '', htmlResolved: true,
  };
}

test('invalidating many different messages and addresses retains no historical key maps', () => {
  const cache = new MailContentCache();
  for (let id = 1; id <= 10_000; id++) {
    cache.invalidateMessage(address, id);
    cache.invalidateAddress('box-' + id + '@example.invalid');
  }
  // An empty getStats() alone would miss leaked generations outside the LRU.
  for (const value of Object.values(cache)) {
    if (value instanceof Map) assert.equal(value.size, 0);
  }
});

for (const scope of ['message', 'address', 'session'] as const) {
  test('late result after ' + scope + ' invalidation cannot overwrite the replacement', async () => {
    const cache = new MailContentCache();
    let finish!: (mail: CachedMailContent) => void;
    // Simulate a provider that ignores its abort signal.
    const old = cache.load(address, 1, () => new Promise(resolve => { finish = resolve; }));
    await Promise.resolve();
    if (scope === 'message') cache.invalidateMessage(address.toUpperCase(), 1);
    if (scope === 'address') cache.invalidateAddress(address.toUpperCase());
    if (scope === 'session') cache.clearAll();
    const replacement = await cache.load(address, 1, async () => mail('new'));
    finish(mail('stale'));
    await assert.rejects(old, { name: 'AbortError' });
    assert.equal(cache.get(address, 1), replacement.content);
    assert.equal(cache.getStats().inFlight, 0);
  });
}

test('cancelling one preview keeps the other consumer active', async () => {
  const cache = new MailContentCache();
  const stop = new AbortController();
  let count = 0;
  const fetcher = async () => { count++; return mail('shared'); };
  const preview = cache.load(address, 1, fetcher, { signal: stop.signal });
  const read = cache.load(address, 1, fetcher);
  stop.abort();
  await assert.rejects(preview, { name: 'AbortError' });
  assert.equal((await read).content.detail.text, 'shared');
  assert.equal(count, 1);
});

test('synchronous invalidation and failed prefetch release their flights', async () => {
  const cache = new MailContentCache();
  await assert.rejects(cache.load(address, 1, async () => {
    cache.invalidateAddress(address);
    return mail('stale');
  }), { name: 'AbortError' });
  await assert.rejects(cache.load(address, 1, () => { throw new Error('offline'); }), /offline/);
  assert.equal(cache.has(address, 1), false);
  assert.equal(cache.getStats().inFlight, 0);
});
