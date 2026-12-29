import { useLayoutEffect, useRef, type RefObject } from 'react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';

// One reveal per committed filter, never one per row, keystroke or SSE update.
// A null key keeps the last committed view in place while a remote request runs.
export function useListTransition(
  panel: RefObject<HTMLElement | null>, key: string | null, selector?: string,
) {
  const reduced = usePrefersReducedMotion();
  const previous = useRef(key);
  useLayoutEffect(() => {
    if (!panel.current || key === null) return;
    const changed = previous.current !== null && previous.current !== key;
    previous.current = key;
    if (!changed) return;
    const viewport = panel.current.querySelector('[data-slot="table-container"]') ?? panel.current;
    viewport.scrollTop = 0;
    // On phones the document owns scrolling. A committed change of history
    // page starts at the first row, while a drawer refresh keeps its position.
    if (viewport.classList.contains('inbox-history') && getComputedStyle(viewport).overflowY !== 'auto') {
      const workspace = viewport.closest<HTMLElement>('.yuond-workspace-scroll');
      if (workspace) workspace.scrollTop = 0;
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    if (reduced) return;
    const body = selector ? panel.current.querySelector(selector) : panel.current;
    // Account cards already animate their own positions.
    const enter = body?.animate?.(
      body.matches('.account-list')
        ? [{ opacity: 0.78 }, { opacity: 1 }]
        : [{ opacity: 0.78, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
      { duration: 155, easing: 'cubic-bezier(.2,.8,.25,1)' }
    );
    return () => enter?.cancel();
  }, [panel, key, selector, reduced]);
}
