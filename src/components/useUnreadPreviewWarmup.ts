import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { evictLatestIfOlder, fetchLatest, peekLatest } from '@/lib/latestPreview';
import { parseServerTimestampMs } from '@/lib/mailEvents';

interface WarmupItem {
  id: number;
  address: string;
  latest_received_at?: string | null;
}

interface Candidate {
  id: number;
  address: string;
  aliasId: number;
  latest: string | null;
  latestMs: number;
}

const MAX_CONCURRENT = 2;
const ROW_DWELL_MS = 85;
const RETRY_COOLDOWN_MS = 15_000;
const MAX_ATTEMPTS = 500;

function parseSecondMs(raw?: string | null): number {
  if (!raw) return Number.NaN;
  const ms = parseServerTimestampMs(raw);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) * 1000 : Number.NaN;
}

export function useUnreadPreviewWarmup<T extends WarmupItem>(
  items: readonly T[],
  sessionGen: number,
  getUnread: (item: T) => number,
  getAliasId: (item: T) => number,
  panel: RefObject<HTMLElement | null>,
) {
  const attemptsRef = useRef(new Map<string, { at: number; meta: string }>());
  const candidates = useMemo(() => {
    const map = new Map<number, Candidate>();
    for (const item of items) {
      if (!(getUnread(item) > 0)) continue;
      const aliasId = getAliasId(item);
      const address = typeof item.address === 'string' ? item.address.trim() : '';
      if (!address || !Number.isInteger(item.id) || !Number.isInteger(aliasId) || aliasId <= 0) continue;
      const latest = item.latest_received_at ?? null;
      map.set(item.id, {
        id: item.id,
        address,
        aliasId,
        latest,
        latestMs: parseSecondMs(latest),
      });
    }
    return map;
  }, [items, getUnread, getAliasId]);

  const candidatesRef = useRef(candidates);
  const syncRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    candidatesRef.current = candidates;
    syncRef.current?.();
  }, [candidates]);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return undefined;

    let disposed = false;
    let hidden = document.hidden;
    const visible = new Set<number>();
    const elements = new Map<number, Element>();
    const queue = new Set<number>();
    let timer: number | undefined;
    const active = new Map<number, AbortController>();
    attemptsRef.current.clear();

    const observer = new IntersectionObserver((entries) => {
      if (disposed || hidden) return;
      for (const entry of entries) {
        const id = Number((entry.target as HTMLElement).dataset.aliasRow);
        if (!Number.isInteger(id) || elements.get(id) !== entry.target) continue;
        if (entry.isIntersecting) {
          if (!candidatesRef.current.has(id)) continue;
          visible.add(id);
          enqueue(id);
        } else {
          release(id);
        }
      }
      if (queue.size && active.size < MAX_CONCURRENT) pump();
    });

    function release(id: number) {
      queue.delete(id);
      visible.delete(id);
      // Only release the speculative consumer. A clicked preview keeps the shared request alive.
      active.get(id)?.abort();
      active.delete(id);
      if (!queue.size) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    }

    // Returns true when the row needs a fetch, evicting a completed summary only if it is older.
    function shouldFetch(cand: Candidate): boolean {
      const cached = peekLatest(cand.address, cand.aliasId, sessionGen);
      if (!cached) return true;
      if (!Number.isFinite(cand.latestMs)) return false;
      const cachedMs = parseSecondMs(cached.received_at);
      if (!Number.isFinite(cachedMs)) return true;
      if (cand.latestMs <= cachedMs) return false;
      evictLatestIfOlder(cand.address, cand.aliasId, sessionGen, cand.latestMs);
      return true;
    }

    function pump() {
      if (disposed || hidden || timer !== undefined) return;
      for (const id of queue) {
        if (active.size >= MAX_CONCURRENT) break;
        queue.delete(id);
        if (!visible.has(id) || active.has(id)) continue;
        const cand = candidatesRef.current.get(id);
        if (!cand || !shouldFetch(cand)) continue;
        const key = `${sessionGen}:${cand.aliasId}:${cand.address.toLowerCase()}`;
        const meta = cand.latest ?? '';
        const last = attemptsRef.current.get(key);
        if (last && last.meta === meta && Date.now() - last.at < RETRY_COOLDOWN_MS) continue;
        start(id, cand, key, meta);
      }
    }

    function enqueue(id: number) {
      if (disposed || hidden || !visible.has(id)) return;
      const candidate = candidatesRef.current.get(id);
      // Invalidate an old summary immediately even while speculative networking waits.
      if (!candidate || !shouldFetch(candidate) || queue.has(id) || active.has(id)) return;
      queue.add(id);
      // Let rows pass during a fling without requesting mail for every single row.
      if (timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined;
          pump();
        }, ROW_DWELL_MS);
      }
    }

    function start(id: number, cand: Candidate, key: string, meta: string) {
      const controller = new AbortController();
      const snapshot = `${cand.aliasId}:${cand.address.toLowerCase()}:${meta}`;
      let succeeded = false;
      active.set(id, controller);
      void fetchLatest(cand.address, cand.aliasId, sessionGen, controller.signal)
        .then(
          (message) => { succeeded = message !== null; },
          () => { succeeded = false; }
        )
        .finally(() => {
          if (active.get(id) !== controller) return;
          active.delete(id);
          if (!controller.signal.aborted) {
            if (succeeded) {
              attemptsRef.current.delete(key);
            } else {
              attemptsRef.current.set(key, { at: Date.now(), meta });
              if (attemptsRef.current.size > MAX_ATTEMPTS) attemptsRef.current.clear();
            }
          }
          if (!disposed && !hidden) {
            if (!controller.signal.aborted && visible.has(id)) {
              const latest = candidatesRef.current.get(id);
              if (latest && `${latest.aliasId}:${latest.address.toLowerCase()}:${latest.latest ?? ''}` !== snapshot) {
                enqueue(id);
              }
            }
            pump();
          }
        });
    }

    function sync() {
      if (disposed || hidden) return;
      const current = candidatesRef.current;
      for (const [id, element] of elements) {
        if (current.has(id) && element.isConnected) continue;
        observer.unobserve(element);
        elements.delete(id);
        release(id);
      }
      if (elements.size < current.size) {
        // One table-local pass even when hundreds of recipients become unread.
        const rows = panel.current?.querySelectorAll<HTMLElement>('[data-alias-row]');
        for (const element of rows ?? []) {
          const id = Number(element.dataset.aliasRow);
          if (!current.has(id) || elements.has(id)) continue;
          elements.set(id, element);
          observer.observe(element);
        }
      }
      for (const id of visible) {
        if (current.has(id)) enqueue(id);
      }
      pump();
    }

    function handleVisibility() {
      if (disposed) return;
      if (document.hidden) {
        if (hidden) return;
        hidden = true;
        observer.disconnect();
        elements.clear();
        visible.clear();
        queue.clear();
        window.clearTimeout(timer);
        timer = undefined;
        for (const controller of active.values()) controller.abort();
        active.clear();
        return;
      }
      if (!hidden) return;
      hidden = false;
      sync();
    }

    document.addEventListener('visibilitychange', handleVisibility);
    syncRef.current = sync;
    if (!hidden) sync();

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      observer.disconnect();
      for (const controller of active.values()) controller.abort();
      active.clear();
      visible.clear();
      elements.clear();
      queue.clear();
      window.clearTimeout(timer);
      attemptsRef.current.clear();
      syncRef.current = null;
    };
  }, [sessionGen, panel]);
}
