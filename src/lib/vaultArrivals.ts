import { api } from './api';
import { readSnapshot } from './mailRefresh';
import { confirmVaultLatest, suspendVaultLatest } from './latestPreview';
import { normalizeMailAddress } from './mailCache';
import { parseServerTimestampMs as timestamp } from './mailEvents';
import type { VaultItem } from './types';
import { createVaultScope, summarizeVaultUnread, type VaultUnread } from './vaultUnread';

const COALESCE_MS = 80;
const RETRY_MS = 1500;

type Mailbox = { address: string; total: number; latest: number };
type Batch = { changed: boolean; retry: boolean };

function snapshot(items: VaultItem[], previous: ReadonlyMap<number, Mailbox>) {
  const result = new Map<number, Mailbox>();
  for (const item of items) {
    if (!Number.isSafeInteger(item?.alias_id) || item.alias_id <= 0) continue;
    const { alias_id: id, total } = item;
    const address = typeof item.address === 'string' ? normalizeMailAddress(item.address) : '';
    const latest = total === 0 ? 0 : timestamp(item.latest_received_at);
    if (!/^[^\s@]+@[^\s@]+$/.test(address) ||
        !Number.isSafeInteger(total) || total < 0 || !Number.isFinite(latest) || result.has(id)) {
      const last = previous.get(id);
      if (last) result.set(id, last);
      else result.delete(id);
      continue;
    }
    result.set(id, { address, total, latest });
  }
  return result;
}

// useRecentFeed handles notifications. This snapshot only reconciles unread
// counts, inbox membership and cached previews after redacted events.
export function createVaultArrivalTracker(
  onUnread: (summary: VaultUnread | null) => void,
  sessionGen: number,
  onScopeChanged: () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let previous = new Map<number, Mailbox>();
  let knownAddresses = new Set<string>();
  // Redacted SSE events must cover both the live page and the last settled
  // baseline. Reuse that membership until either snapshot changes.
  let affectedAddresses: ReadonlySet<string> | null = null;
  let eventRevision = 0;
  let pending: Batch | null = null;
  let refreshPending = false;
  let refreshPromise: Promise<void> | undefined;
  let finishRefresh: (() => void) | undefined;
  let running = false;
  let unreadSuperseded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const scopeChanged = createVaultScope();
  function publish(items: readonly VaultItem[] | null, summary: VaultUnread | null, invalidated = false) {
    if ((summary || invalidated) && scopeChanged(summary ? items : null, invalidated)) {
      onScopeChanged();
    }
    onUnread(summary);
  }

  async function reconcile(batch: Batch | null) {
    const { items, total_vault_count } = await readSnapshot(signal, child => api.listVault({ signal: child }));
    if (signal.aborted) return;
    if (!Array.isArray(items)) throw new Error('Invalid vault snapshot');
    // Keep the preview baseline, but let a newer request publish counts.
    if (!pending && !refreshPending) {
      if (!unreadSuperseded) publish(items, summarizeVaultUnread(items, total_vault_count), batch?.changed);
      settleRefresh();
    }
    const next = snapshot(items, previous);
    if (!unreadSuperseded) {
      knownAddresses = new Set(Array.from(next.values(), box => box.address));
      affectedAddresses = null;
    }
    if (!batch) return;
    if (batch.changed && !pending) {
      for (const [id, box] of next) {
        const old = previous.get(id);
        // snapshot retains the previous object for malformed rows. It proves nothing.
        const unchanged = old !== box && old?.address === box.address &&
          old.total === box.total && old.latest === box.latest;
        confirmVaultLatest(box.address, id, sessionGen, box.total, box.latest, unchanged, eventRevision);
      }
    }
    previous = next;
    affectedAddresses = unreadSuperseded ? null : knownAddresses;
  }

  // One writer, one trailing batch. Additional events never restart the coalescing window.
  function schedule(delay: number) {
    if (running || signal.aborted || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const batch = pending;
      pending = null;
      if (batch || refreshPending) void run(batch);
    }, delay);
  }

  function settleRefresh() {
    finishRefresh?.();
    finishRefresh = undefined;
    refreshPromise = undefined;
  }

  async function run(batch: Batch | null) {
    running = true;
    unreadSuperseded = false;
    refreshPending = false;
    try {
      await reconcile(batch);
    } catch {
      // Never log responses or API errors containing private mailbox data.
      if (!signal.aborted && !pending && !refreshPending) {
        if (!unreadSuperseded) publish(null, null, batch?.changed);
        settleRefresh();
      }
      if (!signal.aborted && !pending && batch && !batch.retry) pending = { ...batch, retry: true };
    } finally {
      running = false;
      if (pending || refreshPending) schedule(pending?.retry && !refreshPending ? RETRY_MS : COALESCE_MS);
    }
  }

  function changed(redacted = true) {
    if (signal.aborted) return;
    if (redacted) {
      if (!affectedAddresses) {
        const addresses = new Set(knownAddresses);
        for (const box of previous.values()) addresses.add(box.address);
        affectedAddresses = addresses;
      }
      // Each push still invalidates any lookup started since the prior push.
      eventRevision = suspendVaultLatest(affectedAddresses);
    }
    if (pending?.retry) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending = { changed: true, retry: false };
    schedule(COALESCE_MS);
  }

  return {
    start() {
      if (!running && !pending && !signal.aborted) void run({ changed: false, retry: false });
    },
    changed,
    reconnect: () => changed(false),
    publishUnread(items: readonly VaultItem[], totalVaultCount?: number) {
      if (signal.aborted) return;
      const summary = summarizeVaultUnread(items, totalVaultCount);
      if (!summary) return;
      knownAddresses = new Set(items.flatMap(item =>
        typeof item.address === 'string' ? [normalizeMailAddress(item.address)] : []));
      affectedAddresses = null;
      // A late tracker response or failure may not replace this publication.
      unreadSuperseded = true;
      publish(items, summary);
    },
    // A read or membership update alone must never advance the preview baseline.
    refreshUnread() {
      if (signal.aborted) return Promise.resolve();
      refreshPending = true;
      refreshPromise ??= new Promise<void>((resolve) => { finishRefresh = resolve; });
      schedule(COALESCE_MS);
      return refreshPromise;
    },
    dispose() {
      controller.abort();
      clearTimeout(timer);
      pending = null;
      refreshPending = false;
      settleRefresh();
      previous.clear();
      knownAddresses.clear();
      affectedAddresses = null;
    },
  };
}
