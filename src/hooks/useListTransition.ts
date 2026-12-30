import { useLayoutEffect, useRef, type RefObject } from 'react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';

// One reveal per committed filter, never one per row, keystroke or SSE update.
// A null key keeps the last committed view in place while a remote request runs.
export function useListTransition(
  panel: RefObject<HTMLElement | null>, key: string | null, selector?: string, resetKey?: string,
) {
  const reduced = usePrefersReducedMotion();
  const previous = useRef(key);
  const lastReset = useRef(resetKey);
  // Even writing scrollTop = 0 on an untouched container can synchronously
  // lay out the entire new table. Remember scroll events without measuring
  // during the scroll, including when the table mounts after a loading state.
  const moved = useRef(new WeakSet<EventTarget>());
  useLayoutEffect(() => {
    const remember = (event: Event) => {
      if (event.target) moved.current.add(event.target === window ? document : event.target);
    };
    window.addEventListener('scroll', remember, { capture: true, passive: true });
    return () => window.removeEventListener('scroll', remember, true);
  }, []);

  useLayoutEffect(() => {
    if (!panel.current || key === null) return;
    const changed = previous.current !== null && previous.current !== key;
    previous.current = key;
    const reset = lastReset.current !== resetKey;
    lastReset.current = resetKey;
    if (!changed && !reset) return;
    const viewport = panel.current.querySelector('[data-slot="table-container"]') ?? panel.current;
    if (moved.current.delete(viewport)) viewport.scrollTop = 0;
    // Paging uses either a nested list, the workspace, or the document.
    // Do not move the outer page on a background refresh or a drawer close.
    if (panel.current.matches('.console-flush-table, #aliases-table-panel')) {
      const workspace = panel.current.closest<HTMLElement>('.yuond-workspace-scroll');
      if (workspace && moved.current.delete(workspace)) workspace.scrollTop = 0;
      if (moved.current.delete(document)) {
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
    }
    // Local search resets the viewport without replaying a reveal on every character.
    if (reduced || !changed) return;
    const body = selector ? panel.current.querySelector(selector) : panel.current;
    // Enter from the leading edge. A positive offset extends the scrollable
    // end of a tightly fitted table, briefly forcing scrollbars on both axes.
    // Account cards already animate their own positions.
    const enter = body?.animate?.(
      body.matches('.account-list')
        ? [{ opacity: 0.78 }, { opacity: 1 }]
        : [{ opacity: 0.78, transform: 'translateY(-3px)' }, { opacity: 1, transform: 'none' }],
      { duration: 155, easing: 'cubic-bezier(.2,.8,.25,1)' }
    );
    return () => enter?.cancel();
  }, [panel, key, selector, reduced, resetKey]);
}
