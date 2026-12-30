// Local-only workload. Run a bundled copy against each revision with esbuild.
// Measures client work and fan-out, not server latency or production capacity.
import assert from 'node:assert/strict';
import { api } from '../src/lib/api';
import { allMail } from '../src/lib/inboxHistory';

const payload = JSON.stringify({
  items: Array.from({ length: 30 }, (_, i) => ({
    id: 30 - i, alias_id: 1, account_id: 1, address: 'team@example.invalid', archived_ms: 1000 - i,
    subject: '测试邮件 ' + i, from: 'sample', received_at: '2026-01-01T08:00:00Z', unread: true, is_vaulted: false,
  })),
  next_cursor: 'next', first_cursor: 'first',
});
const original = globalThis.fetch;
let reads = 0;
globalThis.fetch = async (_url, options) => {
  assert.equal(options?.cache, 'no-store');
  ++reads;
  await Promise.resolve();
  return new Response(payload, { headers: { 'Content-Type': 'application/json' } });
};
try {
  for (const variants of [1, 8]) {
    const durations: number[] = [];
    const counts: number[] = [];
    for (let wave = 0; wave < 34; ++wave) {
      const start = performance.now();
      reads = 0;
      const results = await Promise.all(Array.from({ length: 128 }, (_, i) =>
        api.listInbox({ ...allMail, q: String(i % variants) }, null, new AbortController().signal)));
      const elapsed = performance.now() - start;
      assert.equal(results.length, 128);
      assert.ok(results.every(result => result.items.length === 30));
      if (wave > 3) { durations.push(elapsed); counts.push(reads); }
    }
    durations.sort((a, b) => a - b);
    console.log({ variants, reads: [Math.min(...counts), Math.max(...counts)],
      p50_ms: +durations[14].toFixed(2), p95_ms: +durations[28].toFixed(2) });
  }
} finally {
  globalThis.fetch = original;
}
