import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, ApiError } from '../lib/api';
import { codeOnly, parseArrivals, type ArrivalRecord, type RecentCode } from '../lib/recentCodes';
import { createArrivalWindow, sameRecord } from '../lib/notificationHistory';
import { readSnapshot } from '../lib/mailRefresh';
import { getMonoNowMs } from '../lib/sseTiming';
import {
  computeMailAgeMs,
  failIslandRequest,
  isIslandBatchActive,
  isPageForeground,
  noteIslandSummary,
  recordIslandFetchMs,
  takeSseBatch,
  type DeliverySource,
  type IslandBatchToken,
} from '../lib/deliveryTiming';

const empty: readonly RecentCode[] = [];
const CODE_LIMIT = 10;
const SNAPSHOT_LIMIT = 50;
const RECOVERY_BASE_MS = 15_000;
const RECOVERY_MAX_MS = 60_000;

export interface ArrivalSnapshotOptions {
  partial?: boolean;
  reset?: boolean;
  freezeArrival?: boolean;
  count?: number;
}

function mergeSource(current: DeliverySource, next: DeliverySource): DeliverySource {
  if (current === 'live' || next === 'live') return 'live';
  if (current === 'initial' || current === 'ui') return next;
  return current;
}

function newerFirst(a: ArrivalRecord, b: ArrivalRecord): number {
  return b.archivedMs - a.archivedMs || b.messageId - a.messageId || b.aliasId - a.aliasId;
}

type Options = {
  authenticated: boolean;
  sessionGen: number;
  isCurrent: () => boolean;
  onRevoked: () => void;
  onSnapshot: (rows: ArrivalRecord[], newest?: ArrivalRecord, options?: ArrivalSnapshotOptions) => void;
};

// SSE is an invalidation signal only. One in-flight query and one trailing refresh
// cover bursts, out-of-order commits and reconnects without replaying the full UI.
export function useRecentFeed({ authenticated, sessionGen, isCurrent, onRevoked, onSnapshot }: Options) {
  const [codes, setCodes] = useState<readonly RecentCode[]>(empty);
  const [more, setMore] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [paused, setPaused] = useState(false);
  const current = useRef(empty);
  const pausedRef = useRef(false);
  const lastRowsRef = useRef<ArrivalRecord[]>([]);
  const lastMoreRef = useRef(false);
  const copy = useRef<AbortController | null>(null);
  const revoked = useRef(new Set<string>());
  const schedule = useRef<(notify: boolean, source?: DeliverySource) => void>(() => {});
  const cancelRecoveryRef = useRef<() => void>(() => {});
  const refresh = useCallback((notify = true, source: DeliverySource = 'ui') => schedule.current(notify, source), []);
  const updatePaused = useCallback((next: boolean) => {
    pausedRef.current = next;
    setPaused(next);
  }, []);
  const replace = useCallback((next: readonly RecentCode[]) => {
    const previous = current.current;
    if (next.length === previous.length && next.every((row, index) => sameRecord(row, previous[index]))) return;
    current.current = next;
    setCodes(next);
  }, []);
  const clear = useCallback(() => {
    copy.current?.abort();
    copy.current = null;
    revoked.current.clear();
    lastRowsRef.current = [];
    lastMoreRef.current = false;
    replace(empty);
    updatePaused(false);
    setMore(false);
    setUnavailable(false);
    cancelRecoveryRef.current();
  }, [replace, updatePaused]);

  useEffect(() => {
    if (!codes.length) return;
    const expire = () => {
      const active = current.current;
      const next = active.filter(c => c.expiresAt > Date.now());
      if (next.length === active.length) return;
      replace(next);
      // Pull the next eligible code into the bounded top list once an item expires.
      if (isPageForeground()) refresh(false, 'ui');
    };
    const delay = Math.min(...codes.map(c => c.expiresAt)) - Date.now();
    const timer = window.setTimeout(expire, Math.max(0, delay + 5));
    document.addEventListener('visibilitychange', expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', expire);
    };
  }, [codes, replace, refresh]);

  useEffect(() => {
    if (!authenticated) return;
    lastRowsRef.current = [];
    lastMoreRef.current = false;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const observe = createArrivalWindow();
    let timer: number | undefined;
    let recoveryTimer: number | undefined;
    let recoveryDelay = RECOVERY_BASE_MS;
    let loading = false;
    let pending = false;
    let notify = false;
    let retries = 0;
    let revision = 0;
    let lastLive = -Infinity;
    let pendingSource: DeliverySource = 'initial';
    let retrySource: DeliverySource | null = null;
    let retryBatchToken: IslandBatchToken | null = null;

    function cancelRecovery(resetDelay = true) {
      if (recoveryTimer !== undefined) {
        window.clearTimeout(recoveryTimer);
        recoveryTimer = undefined;
      }
      if (resetDelay) recoveryDelay = RECOVERY_BASE_MS;
    }

    function dropBatch(token: IslandBatchToken | null) {
      if (!token) return;
      try {
        failIslandRequest(sessionGen, token);
      } catch {
        // Timing is best-effort.
      }
    }

    function queue(delay: number) {
      if (signal.aborted || loading || timer !== undefined) return;
      timer = window.setTimeout(load, delay);
    }

    function enqueueSnapshot(show: boolean, source: DeliverySource) {
      pending = true;
      notify ||= show;
      pendingSource = mergeSource(pendingSource, source);
      // Start the first live lookup after a quiet period on the next
      // tick. Retain the existing merge window during a run of signals.
      let delay = show ? 75 : 0;
      if (source === 'live') {
        const now = getMonoNowMs();
        if (now - lastLive >= 500) delay = 0;
        lastLive = now;
      }
      queue(delay);
    }

    function scheduleRecovery() {
      if (signal.aborted || !isCurrent() || recoveryTimer !== undefined || !isPageForeground()) return;
      const delay = recoveryDelay;
      recoveryDelay = Math.min(RECOVERY_MAX_MS, recoveryDelay * 2);
      recoveryTimer = window.setTimeout(() => {
        recoveryTimer = undefined;
        if (signal.aborted || !isCurrent()) return;
        if (!isPageForeground()) {
          recoveryDelay = RECOVERY_BASE_MS;
          return;
        }
        enqueueSnapshot(false, 'ui');
      }, delay);
    }

    async function load() {
      timer = undefined;
      if (signal.aborted || !isCurrent()) return;
      const version = revision;
      const announce = notify;
      const source = pendingSource;
      pendingSource = 'ui';
      let batchToken: IslandBatchToken | null = null;
      if (source === 'live') {
        try {
          const nextToken = takeSseBatch(sessionGen);
          if (nextToken) {
            if (retryBatchToken && retryBatchToken.id !== nextToken.id) dropBatch(retryBatchToken);
            batchToken = nextToken;
          } else if (retryBatchToken && isIslandBatchActive(retryBatchToken)) {
            batchToken = retryBatchToken;
          }
          if (batchToken && !isIslandBatchActive(batchToken)) batchToken = null;
        } catch {
          batchToken = null;
        }
        retryBatchToken = null;
      }
      let fetchStartedMonoMs = 0;
      try {
        fetchStartedMonoMs = getMonoNowMs();
      } catch {
        fetchStartedMonoMs = 0;
      }
      pending = notify = false;
      loading = true;
      try {
        const raw = await readSnapshot(signal, child => api.recentArrivals(child));
        if (!isCurrent() || signal.aborted || version !== revision) {
          if (source === 'live') dropBatch(batchToken);
          return;
        }
        let responseMonoMs = fetchStartedMonoMs;
        try {
          responseMonoMs = getMonoNowMs();
        } catch {
          responseMonoMs = fetchStartedMonoMs;
        }
        const { rows: parsedRows, more: parsedMore, retry } = parseArrivals(raw);
        if (!retry) cancelRecovery();
        setUnavailable(false);
        let rows = parsedRows;
        let more = parsedMore;
        if (retry) {
          // A retry snapshot has unreadable candidates missing. Keep the last
          // good rows so an incomplete response never clears the current view.
          const now = Date.now();
          const merged = new Map<string, ArrivalRecord>();
          for (const row of lastRowsRef.current) {
            if (row.expiresAt > now) merged.set(row.id, row);
          }
          for (const row of parsedRows) merged.set(row.id, row);
          const total = merged.size;
          rows = [...merged.values()].sort(newerFirst).slice(0, SNAPSHOT_LIMIT);
          more = parsedMore || lastMoreRef.current || total > SNAPSHOT_LIMIT;
        }
        lastRowsRef.current = rows;
        lastMoreRef.current = more;
        const { newest, count } = observe(rows, announce || notify, Date.now());
        if (!retry) {
          for (const id of revoked.current) {
            if (!rows.some(row => row.id === id)) revoked.current.delete(id);
          }
        }
        const withCode = rows.filter(row => row.otp && !revoked.current.has(row.id));
        replace(withCode.slice(0, CODE_LIMIT).map(codeOnly));
        setMore(more || withCode.length > CODE_LIMIT);
        const frozen = pausedRef.current;
        // Do not replace or pop the island while the user is interacting with it;
        // the expanded panel still receives the fresh code list and new-count.
        const displayedNewest = frozen ? undefined : newest;
        try {
          if (
            ((source === 'live' && batchToken !== null) || source === 'poll') &&
            isPageForeground()
          ) {
            recordIslandFetchMs(responseMonoMs - fetchStartedMonoMs);
          }
          if (source === 'live' || displayedNewest) {
            const summaryTarget = displayedNewest
              ? {
                  id: displayedNewest.id,
                  messageId: displayedNewest.messageId,
                  codeId: displayedNewest.otp ? displayedNewest.id : undefined,
                  expiresAt: displayedNewest.expiresAt,
                }
              : null;
            noteIslandSummary({
              sessionGen,
              source,
              target: summaryTarget,
              mailAgeMs: summaryTarget && displayedNewest
                ? computeMailAgeMs(raw, displayedNewest.aliasId, displayedNewest.messageId)
                : null,
              batchToken,
            });
          }
        } catch {
          if (source === 'live') dropBatch(batchToken);
        }
        onSnapshot(rows, newest, { partial: retry, freezeArrival: frozen, count });
        if (retry && retries < 2) {
          pending = true;
          retries++;
          retrySource = source;
          if (source === 'live') retryBatchToken = batchToken;
        } else {
          retries = 0;
          // The last SSE signal may have already arrived before the MIME
          // became readable. Partial results need the same capped recovery.
          if (retry && !pending) scheduleRecovery();
        }
      } catch (error) {
        if (signal.aborted || version !== revision || !isCurrent()) {
          if (source === 'live') dropBatch(batchToken);
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          if (source === 'live') dropBatch(batchToken);
          pending = false;
          notify = false;
          retries = 0;
          retrySource = null;
          onRevoked();
          return;
        }
        if (error instanceof ApiError && error.status === 403) {
          if (source === 'live') dropBatch(batchToken);
          pending = false;
          notify = false;
          retries = 0;
          retrySource = null;
          clear();
          onSnapshot([], undefined, { reset: true });
          return;
        }
        notify ||= announce;
        if (retries++ < 2) {
          pending = true;
          retrySource = source;
          if (source === 'live') retryBatchToken = batchToken;
        } else {
          setUnavailable(true);
          retries = 0;
          retrySource = null;
          if (source === 'live') dropBatch(batchToken);
          // A concurrent refresh already queued in `finally` gets the next try;
          // otherwise fall back to a single capped background recovery timer.
          if (!pending) scheduleRecovery();
        }
      } finally {
        loading = false;
        if (pending) {
          if (retrySource) {
            pendingSource = mergeSource(pendingSource, retrySource);
            retrySource = null;
          }
          queue(retries ? retries * 700 : 90);
        }
      }
    }

    cancelRecoveryRef.current = () => cancelRecovery();
    schedule.current = (show, source = 'ui') => {
      cancelRecovery();
      enqueueSnapshot(show, source);
    };
    const mutation = (event: Event) => {
      revision++;
      if (event.type === 'yuond:mail-scope') onSnapshot([], undefined, { reset: true });
      copy.current?.abort();
      lastRowsRef.current = [];
      lastMoreRef.current = false;
      replace(empty);
      schedule.current(false, 'mutation');
    };
    window.addEventListener('yuond:mail-updated', mutation);
    window.addEventListener('yuond:mail-scope', mutation);
    schedule.current(false, 'initial');
    return () => {
      lifetime.abort();
      copy.current?.abort();
      window.clearTimeout(timer);
      cancelRecovery();
      cancelRecoveryRef.current = () => {};
      window.removeEventListener('yuond:mail-updated', mutation);
      window.removeEventListener('yuond:mail-scope', mutation);
      schedule.current = () => {};
      if (retryBatchToken) dropBatch(retryBatchToken);
      retryBatchToken = null;
    };
  }, [sessionGen, authenticated, isCurrent, onRevoked, onSnapshot, replace, clear]);

  const copyCode = useCallback(async (target: RecentCode) => {
    const available = () => isCurrent() && current.current.some(c => c.id === target.id &&
      c.otp === target.otp && c.address === target.address && c.isVaulted === target.isVaulted &&
      c.expiresAt > Date.now());
    if (!target.otp || !available()) return false;
    copy.current?.abort();
    const controller = new AbortController();
    copy.current = controller;
    const { signal } = controller;
    try {
      const raw = await readSnapshot(signal, child => api.recentArrivals(child, target));
      if (signal.aborted || !available()) return false;
      const { rows } = parseArrivals(raw);
      const item = rows[0];
      if (rows.length !== 1 || item.id !== target.id || item.otp !== target.otp ||
          item.address !== target.address || item.accountId !== target.accountId ||
          item.isVaulted !== target.isVaulted) {
        revoked.current.add(target.id);
        replace(current.current.filter(c => c.id !== target.id));
        refresh(false);
        toast.error('这条验证码已更新或不可用');
        return false;
      }
      // Do not put the plaintext into a temporary DOM textarea, even in a fallback.
      try {
        await navigator.clipboard.writeText(item.otp);
        return !signal.aborted && isCurrent();
      } catch {
        if (!signal.aborted && isCurrent()) toast.error('无法写入剪贴板，请检查浏览器权限');
      }
    } catch (error) {
      if (signal.aborted || !isCurrent()) return false;
      if (error instanceof ApiError && error.status === 401) onRevoked();
      else {
        if (error instanceof ApiError && error.status === 403) {
          clear();
          onSnapshot([], undefined, { reset: true });
        }
        toast.error('暂时无法核对验证码，请重试');
      }
    } finally {
      if (copy.current === controller) copy.current = null;
    }
    return false;
  }, [clear, isCurrent, onRevoked, onSnapshot, refresh, replace]);

  const value = useMemo(() => ({ codes, more, unavailable, copyCode, setPaused: updatePaused, refresh }), [codes, more, unavailable, copyCode, refresh, updatePaused]);
  return { value, clear, refresh, paused };
}
