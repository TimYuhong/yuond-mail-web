import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAuthCore } from '@/context/AuthContext';
import type { AliasItem } from '@/lib/types';

// Keep arrival bursts to one refresh at a time, including a trailing update if needed.
export function useAliasMailRefresh(items: AliasItem[], reload: () => Promise<void>) {
  const { subscribeMail } = useAuthCore();
  const latest = useRef(reload);
  const addresses = useRef(new Set<string>());
  useLayoutEffect(() => { latest.current = reload; }, [reload]);
  useLayoutEffect(() => {
    addresses.current = new Set(items.map((item) => item.address.trim().toLowerCase()));
  }, [items]);

  useEffect(() => {
    let timer: number | undefined;
    let pending = false;
    let active = true;
    const unsubscribe = subscribeMail((changed, source) => {
      if (source === 'poll' || !addresses.current.size) return;
      if (changed.length && !changed.some((a) => addresses.current.has(a.trim().toLowerCase()))) return;
      pending = true;
      if (timer !== undefined) return;
      timer = window.setTimeout(async () => {
        while (active && pending && addresses.current.size) {
          pending = false;
          await latest.current();
        }
        timer = undefined;
      }, 350);
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribeMail]);
}
