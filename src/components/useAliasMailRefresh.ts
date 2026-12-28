import { useLayoutEffect, useRef } from 'react';
import { useAuthCore } from '@/context/AuthContext';
import type { AliasItem } from '@/lib/types';

interface AliasListRefresh {
  request: object;
  unreadKey: string;
  paused: boolean;
  interrupted: boolean;
}

// Account detail watches its own rows. A filtered list also needs off-page arrivals for counts.
export function useAliasMailRefresh(
  items: AliasItem[],
  reload: () => Promise<void>,
  list?: AliasListRefresh
) {
  const { subscribeMail } = useAuthCore();
  const latest = useRef(reload);
  const addresses = useRef(new Set<string>());
  const request = list?.request;
  const unreadKey = list?.unreadKey;
  const paused = list?.paused ?? false;
  const interrupted = list?.interrupted ?? false;
  const previousKey = useRef(unreadKey);
  const update = useRef<(changed: boolean, paused: boolean) => void>(() => {});
  useLayoutEffect(() => { latest.current = reload; }, [reload]);
  useLayoutEffect(() => {
    addresses.current = new Set(items.map((item) => item.address.trim().toLowerCase()));
  }, [items]);

  useLayoutEffect(() => {
    let timer: number | undefined;
    let pending = false;
    let blocked = false;
    let running = false;
    let active = true;
    const schedule = () => {
      if (!active || blocked || running || !pending || timer !== undefined) return;
      timer = window.setTimeout(async () => {
        timer = undefined;
        if (blocked || !active) return;
        pending = false;
        if (!request && !addresses.current.size) return;
        running = true;
        try {
          await latest.current();
        } finally {
          running = false;
          schedule();
        }
      }, 350);
    };
    update.current = (changed, pause) => {
      blocked = pause;
      if (changed) pending = true;
      schedule();
    };
    const unsubscribe = subscribeMail((changed, source) => {
      if (source === 'poll') return;
      if (!request) {
        if (!addresses.current.size) return;
        if (changed.length && !changed.some((a) => addresses.current.has(a.trim().toLowerCase()))) return;
      }
      pending = true;
      schedule();
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribeMail, request]);

  useLayoutEffect(() => {
    update.current(interrupted || previousKey.current !== unreadKey, paused);
    previousKey.current = unreadKey;
  }, [request, subscribeMail, unreadKey, paused, interrupted]);
}
