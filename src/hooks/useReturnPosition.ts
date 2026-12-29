import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuthCore } from '../context/AuthContext';

const DETAIL_HASH_RE = /^#?\/accounts\/\d+(?:[/?#]|$)/;
const SCROLL_SELECTOR = 'main.yuond-workspace-scroll';

interface SavedPosition {
  sessionGen: number;
  fromIdx: number | null;
  detailIdx: number | null;
  listHash: number;
  mainTop: number;
  windowY: number;
}

let savedPosition: SavedPosition | null = null;

function readHistoryIdx(): number | null {
  const idx = window.history.state?.idx;
  return typeof idx === 'number' && Number.isFinite(idx) ? idx : null;
}

function hashListKey(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  }
  return hash >>> 0;
}

// Render four desktop rows first. Let React interrupt offscreen work on navigation
// or typing. A return from details needs the full grid to restore scroll and focus.
const FIRST_ROWS = 12;

export function useAccountGridRows<T>(rows: T[], ready: boolean) {
  const [restoring] = useState(() => savedPosition !== null);
  const largeGrid = ready && !restoring && rows.length > FIRST_ROWS;
  const showAll = useDeferredValue(largeGrid, false);
  const deferTail = largeGrid && !showAll;
  useAccountsReturnPosition(ready && !deferTail);
  return deferTail ? rows.slice(0, FIRST_ROWS) : rows;
}

function useAccountsReturnPosition(ready: boolean) {
  const { sessionGen } = useAuthCore();
  const { pathname, search } = useLocation();
  const listHash = hashListKey(pathname + search);
  const pendingRef = useRef<{ mainTop: number; windowY: number; listHash: number } | null>(null);
  const latestRef = useRef({ sessionGen, listHash });
  latestRef.current = { sessionGen, listHash };

  useLayoutEffect(() => {
    const mountIdx = readHistoryIdx();
    const saved = savedPosition;
    savedPosition = null;
    if (
      saved &&
      saved.sessionGen === latestRef.current.sessionGen &&
      saved.listHash === latestRef.current.listHash &&
      (mountIdx === null ||
        saved.fromIdx === null ||
        saved.detailIdx === null ||
        mountIdx === saved.fromIdx ||
        mountIdx === saved.detailIdx + 1) &&
      (saved.mainTop > 0 || saved.windowY > 0)
    ) {
      pendingRef.current = {
        mainTop: saved.mainTop,
        windowY: saved.windowY,
        listHash: saved.listHash,
      };
    }

    return () => {
      if (!DETAIL_HASH_RE.test(window.location.hash || '')) {
        savedPosition = null;
        return;
      }
      const main = document.querySelector<HTMLElement>(SCROLL_SELECTOR);
      savedPosition = {
        sessionGen: latestRef.current.sessionGen,
        fromIdx: mountIdx,
        detailIdx: readHistoryIdx(),
        listHash: latestRef.current.listHash,
        mainTop: main ? main.scrollTop : 0,
        windowY: window.scrollY || 0,
      };
    };
  }, []);

  useEffect(() => {
    if (!ready || !pendingRef.current) return;
    const target = pendingRef.current;
    if (latestRef.current.listHash !== target.listHash) {
      pendingRef.current = null;
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      pendingRef.current = null;
      const main = document.querySelector<HTMLElement>(SCROLL_SELECTOR);
      if (main && target.mainTop > 0) main.scrollTop = target.mainTop;
      if (target.windowY > 0) window.scrollTo({ top: target.windowY, left: 0, behavior: 'auto' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [ready, listHash]);
}
