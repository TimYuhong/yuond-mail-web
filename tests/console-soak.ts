// Offline, deterministic workload. One synthetic second per iteration.
// node --expose-gc tests/console-soak.ts [wall-seconds] [simulated-hours]
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { MailContentCache, type CachedMailContent } from '../src/lib/mailCache.ts';
import { mergeNotificationHistory } from '../src/lib/notificationHistory.ts';
import { sharedSignal } from '../src/lib/motionSignals.ts';

const wallMs = Number(process.argv[2] ?? 0) * 1000;
const hours = Number(process.argv[3] ?? 24);
assert.ok(Number.isSafeInteger(hours) && hours > 0 && Number.isFinite(wallMs) && wallMs >= 0);
assert.ok(global.gc, 'Run with --expose-gc for comparable heap samples');
const start = performance.now();
let now = Date.UTC(2026, 0, 1);
const cache = new MailContentCache({ now: () => now });
let history: { id: string; archivedMs: number; expiresAt: number; messageId: number }[] = [];
let underlying = 0, calls = 0, deliveries = 0;
let emit: (() => void) | undefined;
const listen = sharedSignal(notify => {
  assert.equal(++underlying, 1);
  emit = notify;
  return () => { --underlying; emit = undefined; };
});

function snapshot(hour: number) {
  const stats = cache.getStats();
  assert.ok(stats.count <= 30 && stats.bytes <= 32 * 1024 * 1024);
  assert.equal(stats.inFlight, 0);
  assert.equal(underlying, 0);
  assert.equal(history.length, hour ? 50 : 0);
  assert.equal(deliveries, 3 * hour * 3600);
  assert.equal(calls, hour * 3600);
  // Inspect all maps so an unbounded side index cannot hide behind a capped cache.
  const sizes = Object.fromEntries(Object.entries(cache).flatMap(([k, v]) => v instanceof Map ? [[k, v.size]] : []));
  global.gc!();
  const heap = process.memoryUsage().heapUsed;
  console.log(JSON.stringify({ hour, wallMs: Math.round(performance.now() - start), calls, deliveries, heap, sizes, ...stats }));
}

snapshot(0);
const steps = hours * 3600;
for (let i = 1; i <= steps; ) {
  const off = Array.from({ length: 3 }, () => listen(() => ++deliveries));
  for (let j = 0; j < 60; j++, i++) {
    now += 1000;
    const alias = Math.ceil(i / 10);
    const address = 'team-' + alias + '@example.invalid';
    const row = { id: alias + ':' + i, messageId: i, archivedMs: now, expiresAt: now + 300_000 };
    history = mergeNotificationHistory(history, [row], true, now);
    assert.equal(history[0]?.messageId, i);
    emit!();
    const fetcher = async (): Promise<CachedMailContent> => {
      ++calls;
      return {
        detail: {
          id: i, alias_id: alias, address, subject: 'Example ' + i, from: 'test@example.invalid', to: address,
          received_at: new Date(now).toISOString(), otp: '', has_html: false, text: 'x'.repeat(1024), attachments: [], html_url: '',
        },
        html: '', htmlResolved: true,
      };
    };
    const [preview, reader] = await Promise.all([cache.load(address, i, fetcher), cache.load(address, i, fetcher)]);
    assert.equal(reader.content, preview.content);
    assert.equal(cache.get(address, i), reader.content);
    if (i % 3 === 0) cache.invalidateMessage(address, i);
    if (i % 20 === 0) cache.invalidateAddress(address);
    assert.equal(cache.has(address, i), i % 3 !== 0 && i % 20 !== 0);
  }
  off.forEach(fn => fn());
  const seconds = i - 1;
  const wait = (seconds / steps) * wallMs - (performance.now() - start);
  if (wait > 0) await delay(wait);
  if (seconds % 3600 === 0) snapshot(seconds / 3600);
}
