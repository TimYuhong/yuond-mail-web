import { api } from './api';
import { normalizeMailAddress } from './mailCache';
import { parseServerTimestampMs as timestamp, MAIL_FRESH_MS as FRESH_MS, parseMailListItem } from './mailEvents';
import type { MailListItem, VaultItem } from './types';
import { summarizeVaultUnread, type VaultUnread } from './vaultUnread';

const MAX_CANDIDATES = 20;
const COALESCE_MS = 80;
const RETRY_MS = 1500;

type Mailbox = { address: string; total: number; latest: number; joinedAt: number };
type Arrival = { address: string; message: MailListItem; time: number; order: number };
type Batch = { order: number; count: number; retry: boolean };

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
    const seconds = item.created_at;
    const joinedAt = Number.isSafeInteger(seconds) && seconds > 0 && seconds * 1000 <= Date.now() + FRESH_MS
      ? seconds * 1000
      : 0;
    result.set(id, { address, total, latest, joinedAt });
  }
  return result;
}

export function createVaultArrivalTracker(
  onArrival: (address: string, message: MailListItem, order: number) => void,
  onUnread?: (summary: VaultUnread | null) => void
) {
  const controller = new AbortController();
  const { signal } = controller;
  const seen = new Map<string, number>();
  const deferred = new Map<number, Mailbox & { order: number }>();
  let previous = new Map<number, Mailbox>();
  // Server timestamps may have only second precision.
  const sessionStart = Math.floor(Date.now() / 1000) * 1000;
  let since = sessionStart;
  let pending: Batch | null = null;
  let refreshPending = false;
  let refreshPromise: Promise<void> | undefined;
  let finishRefresh: (() => void) | undefined;
  let running = false;
  let unreadSuperseded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function reconcile(batch: Batch | null) {
    const started = Math.floor(Date.now() / 1000) * 1000;
    const { items, total_vault_count } = await api.listVault({ signal });
    if (signal.aborted) return;
    if (!Array.isArray(items)) throw new Error('Invalid vault snapshot');
    // A change during this request requires a newer count, but the tracker
    // still needs this snapshot to preserve its event ordering and baseline.
    if (!pending && !refreshPending) {
      if (!unreadSuperseded) onUnread?.(summarizeVaultUnread(items, total_vault_count));
      settleRefresh();
    }
    if (!batch) return;
    return detectArrivals(batch, snapshot(items, previous), started);
  }

  async function detectArrivals(batch: Batch, next: Map<number, Mailbox>, started: number) {
    if (!batch.count) {
      // The initial response may already include a push received while it was in flight.
      // Leave only those possible arrivals unbaselined for the queued change.
      if (pending) {
        for (const [id, box] of next) {
          if (box.latest >= since) next.delete(id);
        }
      } else {
        since = started;
      }
      previous = next;
      return;
    }

    const arrivals: Arrival[] = [];
    let failed = false;
    for (const id of deferred.keys()) {
      if (!next.has(id)) deferred.delete(id);
    }
    for (const [id, box] of next) {
      if (signal.aborted) return;
      const prior = previous.get(id);
      const old = prior?.address === box.address ? prior : undefined;
      const retry = deferred.get(id);
      deferred.delete(id);
      const order = retry?.address === box.address && retry.total === box.total && retry.latest === box.latest
        ? retry.order : batch.order;
      if (!box.total || Math.abs(Date.now() - box.latest) > FRESH_MS) continue;
      const earliest = old ? old.latest : Math.max(since, box.joinedAt);
      if (box.latest < earliest) continue;
      if (old && box.latest === old.latest && box.total <= old.total) continue;
      // An older import can grow the count without changing the pre-login latest message.
      if (old && box.latest === old.latest && box.latest < sessionStart) continue;

      const delta = old ? Math.max(1, box.total - old.total) : Math.min(box.total, batch.count);
      const limit = Math.min(delta, MAX_CANDIDATES);
      try {
        const page = await api.listMessages(box.address, { limit, signal });
        if (signal.aborted) return;
        if (page.alias_id !== id || typeof page.address !== 'string' ||
            normalizeMailAddress(page.address) !== box.address ||
            !Array.isArray(page.messages) || !page.messages.length ||
            (page.total_count !== undefined && page.total_count !== box.total)) {
          throw new Error('Inconsistent vault message list');
        }
        const candidates: Arrival[] = [];
        for (const raw of page.messages.slice(0, limit)) {
          const message = parseMailListItem(raw);
          if (!message || !Number.isSafeInteger(message.id)) throw new Error('Invalid mail item');
          const time = timestamp(message.received_at);
          if (!Number.isFinite(time)) throw new Error('Invalid mail timestamp');
          if (Math.floor(time / 1000) > Math.floor(box.latest / 1000)) {
            throw new Error('Vault snapshot superseded');
          }
          if (time < earliest || Math.abs(Date.now() - time) > FRESH_MS) continue;
          candidates.push({ address: box.address, message, time, order });
        }
        arrivals.push(...candidates);
      } catch {
        if (signal.aborted) return;
        // Keep this mailbox's last good baseline. Other mailboxes can still advance.
        deferred.set(id, { ...box, order });
        if (old) next.set(id, old);
        else next.delete(id);
        failed = true;
      }
    }
    if (signal.aborted) return;
    previous = next;
    if (!failed) since = started;
    const now = Date.now();
    for (const [key, time] of seen) {
      if (now - time > FRESH_MS) seen.delete(key);
    }
    // Keep the shared SSE order. Distinct IDs break ties within the same second and batch.
    arrivals.sort((a, b) => a.time - b.time || a.message.id - b.message.id);
    for (const { address, message, time, order } of arrivals) {
      if (signal.aborted) return;
      const key = address + ':' + message.id;
      if (seen.has(key) || Math.abs(now - time) > FRESH_MS) continue;
      seen.set(key, time);
      onArrival(address, message, order);
    }
    return failed;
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
    let failed = false;
    try {
      failed = Boolean(await reconcile(batch));
    } catch {
      // Never log responses or API errors containing private mailbox data.
      if (!signal.aborted && !pending && !refreshPending) {
        if (!unreadSuperseded) onUnread?.(null);
        settleRefresh();
      }
      failed = true;
    } finally {
      running = false;
      if (!signal.aborted) {
        if (failed && batch) {
          if (pending) pending.count += batch.count;
          else if (!batch.retry) pending = { ...batch, retry: true };
        }
        if (pending || refreshPending) schedule(pending?.retry && !refreshPending ? RETRY_MS : COALESCE_MS);
      }
    }
  }

  function changed(order: number) {
    if (signal.aborted) return;
    if (pending?.retry) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending = { order, count: (pending?.count ?? 0) + 1, retry: false };
    schedule(COALESCE_MS);
  }

  void run({ order: 0, count: 0, retry: false });
  return {
    changed,
    reconnect: changed,
    publishUnread(items: readonly VaultItem[], totalVaultCount?: number) {
      if (signal.aborted) return;
      const summary = summarizeVaultUnread(items, totalVaultCount);
      if (!summary) return;
      // Only one tracker request runs at a time. Keep processing its arrivals,
      // but neither its counts nor a late failure may replace this publication.
      unreadSuperseded = true;
      onUnread?.(summary);
    },
    // A read or membership update alone must never advance the arrival baseline.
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
      deferred.clear();
      seen.clear();
    },
  };
}
