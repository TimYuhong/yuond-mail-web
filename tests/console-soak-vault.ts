// Bundle offline with esbuild, e.g. node_modules/.bin/esbuild tests/console-soak-vault.ts
// --bundle --platform=node --format=esm --define:import.meta.env='{}' --outfile=/tmp/vault-soak.mjs
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { api } from '../src/lib/api';
import { createVaultArrivalTracker } from '../src/lib/vaultArrivals';
import { latestRevision, peekLatest, resetLatestSession, seedLatest } from '../src/lib/latestPreview';
import type { VaultItem } from '../src/lib/types';

const size = 1000;
const events = 1000;
function item(i: number): VaultItem {
  return { alias_id: i, address: 'vault-' + i + '@example.invalid', account_id: 1, total: 0, unread: 0 } as VaultItem;
}
let calls = 0;
const baseline = Array.from({ length: size }, (_, i) => item(i + 1));
const next = Array.from({ length: size }, (_, i) => item(i + size + 1));
const outside = item(size * 2 + 1);
const original = api.listVault;
api.listVault = async () => {
  ++calls;
  return { items: baseline, total_vault_count: size, account_vault_count: size, account_counts: {} };
};

function seed(box: VaultItem) {
  seedLatest(box.address, box.alias_id, 1, {
    id: 1, subject: 'sample', from: 'test@example.invalid', received_at: new Date().toISOString(),
    otp: '', content_state: 'available', unread: true,
  });
}
function visible(box: VaultItem) {
  return !!peekLatest(box.address, box.alias_id, 1);
}

const tracker = createVaultArrivalTracker(null, undefined, 1);
try {
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  for (const box of baseline.slice(0, 40)) seed(box);
  const samples: number[] = [];
  for (let round = 0; round <= 7; round++) {
    const revision = latestRevision();
    const start = performance.now();
    for (let i = 0; i < events; ++i) tracker.changed(i);
    const elapsed = performance.now() - start;
    assert.equal(latestRevision() - revision, events);
    if (round > 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({ size, events, samples, medianMs: samples[Math.floor(samples.length / 2)] }));

  // A page publication must refresh the union with the last settled baseline.
  resetLatestSession();
  tracker.publishUnread(next, next.length);
  for (const box of [baseline[0], next[0], outside]) { seed(box); assert.ok(visible(box)); }
  tracker.changed(1);
  assert.ok(!visible(baseline[0]));
  assert.ok(!visible(next[0]));
  assert.ok(visible(outside));

  // The pending burst and the manual refresh must use one trailing snapshot.
  await tracker.refreshUnread();
  assert.equal(calls, 2);
  resetLatestSession();
  seed(next[0]);
  seed(baseline[0]);
  tracker.changed(2);
  assert.ok(!visible(baseline[0]));
  assert.ok(visible(next[0]));
} finally {
  tracker.dispose();
  resetLatestSession();
  api.listVault = original;
}

// Optional paced SSE run with real timer coalescing and repeated mounts.
// node --expose-gc /tmp/vault-soak.mjs 180
const seconds = Number(process.argv[2] ?? 0);
if (seconds) {
  assert.ok(global.gc, 'Run with --expose-gc');
  assert.ok(Number.isSafeInteger(seconds) && seconds > 0);
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const count = seconds * 100;
  const started = performance.now();
  let mounts = 0, snapshots = 0, signals = 0, publications = 0;
  let maxInflight = 0, active = 0, late = 0;
  const heap: number[] = [];
  api.listVault = async () => {
    ++snapshots;
    maxInflight = Math.max(maxInflight, ++active);
    await delay(4);
    --active;
    return { items: baseline, total_vault_count: size, account_vault_count: size, account_counts: {} };
  };
  try {
    while (signals < count) {
      let mounted = true;
      const scope = createVaultArrivalTracker(null, summary => {
        if (!mounted) ++late;
        if (summary?.totalVaultCount === size) ++publications;
      }, ++mounts);
      try {
        const end = Math.min(signals + 500, count);
        while (signals < end) {
          const wait = started + signals * 10 - performance.now();
          if (wait > 0) await delay(wait);
          for (let j = 0; j < 10; ++j) scope.changed(++signals);
        }
        if (mounts % 6 === 0) {
          global.gc();
          heap.push(process.memoryUsage().heapUsed);
        }
      } finally {
        mounted = false;
        scope.dispose();
      }
    }
    await delay(125);
    assert.equal(signals, count);
    assert.equal(active, 0);
    assert.equal(maxInflight, 1);
    assert.equal(late, 0);
    assert.ok(publications > 0 && snapshots < count);
    console.log(JSON.stringify({ wallMs: Math.round(performance.now() - started), signals, mounts, snapshots,
      publications, active, maxInflight, late, heap }));
  } finally {
    api.listVault = original;
  }
}
