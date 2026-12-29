import { useCallback, useRef, type MouseEvent } from 'react';

type Side = 'list' | 'detail';
let pending: { id: number; from: Side; rects: DOMRect[]; timer: number } | undefined;

function clearPending() {
  window.clearTimeout(pending?.timer);
  pending = undefined;
}

const reduced = () => document.documentElement.hasAttribute('data-quiet') || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const parts = (node: HTMLElement) => Array.from(node.querySelectorAll('.account-mark, [data-account-name]'));

export function useAccountTransition(id: number, side: Side) {
  const root = useRef<HTMLDivElement | null>(null);

  function capture(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    clearPending();
    if (!root.current || reduced()) return;
    const rects = parts(root.current).map(part => part.getBoundingClientRect());
    pending = { id, from: side, rects, timer: window.setTimeout(clearPending, 2000) };
  }

  // The destination identity mounts only after its account data arrives.
  const ref = useCallback((node: HTMLDivElement | null) => {
    root.current = node;
    if (!node || pending?.id !== id || pending.from === side) return;
    const { rects } = pending;
    clearPending();
    if (reduced()) return;
    const targets = parts(node);
    const destinations = targets.map(part => part.getBoundingClientRect());
    targets.forEach((part, index) => {
      const start = rects[index];
      const end = destinations[index];
      if (!start?.width || !end.width || !part.animate) return;
      const x = start.left - end.left;
      const y = start.top - end.top;
      const ratio = 48 / Math.max(48, Math.hypot(x, y));
      part.animate([
        { transform: `translate(${x * ratio}px, ${y * ratio}px)`, opacity: 0.55 },
        { transform: 'none', opacity: 1 },
      ], { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    });
  }, [id, side]);

  return { ref, capture };
}
