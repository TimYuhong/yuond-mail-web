import { useLayoutEffect } from 'react';
import { cancelFrame, frame } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useHoverPill } from './HoverPill';
import './list-hover-pill.css';

const DISABLED = '[inert], [aria-disabled=true], [data-disabled], :disabled';
const ACTIVE = '[data-expanded], [data-selected], .inbox-message-row[data-active="true"], [data-state="selected"], [data-invalid="true"], [aria-pressed="true"]';

type Props = { selector: string; tag?: 'span' | 'li' | 'div' };

export function ListHoverPill({ selector, tag }: Props) {
  const { ref, pill, place, hide } = useHoverPill('list-hover-pill', tag);
  const reduced = usePrefersReducedMotion();

  useLayoutEffect(() => {
    const host = ref.current!.parentElement!;
    host.dataset.hoverList = '';
    const keys = host.matches('[role=listbox]') ? host.ownerDocument : host;
    let row: HTMLElement | null = null;
    let initialResize = false;
    let gapTimer: number | undefined;
    let resize: ResizeObserver | undefined;
    let changes: MutationObserver | undefined;
    function clear() {
      window.clearTimeout(gapTimer);
      cancelFrame(showRow);
      if (!row) return;
      delete host.dataset.hoveringRow;
      row = null;
      hide();
      resize?.disconnect();
      changes?.disconnect();
    }

    function position(instant: boolean) {
      if (!row || !host.contains(row) || row.matches(ACTIVE) || row.closest(DISABLED)) {
        clear();
        return;
      }
      const box = row.getBoundingClientRect();
      const origin = host.getBoundingClientRect();
      // Popovers scale in. Use local layout coordinates during their animation.
      const scaleX = origin.width / host.offsetWidth || 1;
      const scaleY = origin.height / host.offsetHeight || 1;
      place({
        x: (box.left - origin.left) / scaleX + host.scrollLeft - host.clientLeft,
        y: (box.top - origin.top) / scaleY + host.scrollTop - host.clientTop,
        width: box.width / scaleX, height: box.height / scaleY,
      }, instant || reduced);
      if (!host.hasAttribute('data-hovering-row')) host.dataset.hoveringRow = '';
    }

    function enter(event: PointerEvent) {
      if (event.pointerType !== 'mouse') return clear();
      if (!(event.target instanceof Element)) return;
      window.clearTimeout(gapTimer);
      const next = event.target.closest<HTMLElement>(selector);
      if (row === next) return;
      if (!next || !host.contains(next)) {
        // Keep velocity across the narrow gutters between rows, but never paint
        // an inactive option, a preview, or a destructive command.
        if (event.target.closest('tr, [role^=menuitem], [aria-disabled=true]')) clear();
        else gapTimer = window.setTimeout(clear, 75);
        return;
      }
      // Give immediate feedback on entry and clear expanded rows synchronously.
      // Coalesce only moves between eligible rows before the next paint.
      if (next.matches(ACTIVE) || next.closest(DISABLED)) return clear();
      const entering = !row;
      row = next;
      if (entering) showRow();
      else frame.read(showRow);
    }

    function showRow() {
      position(false);
      if (!row) return;
      // Observe just the hovered row while it can move. Filtering, expanding
      // another row, and opening a drawer must not leave a stale highlight.
      changes ??= new MutationObserver(() => {
        if (!row || !host.contains(row) || row.matches(ACTIVE) || row.closest(DISABLED)) clear();
      });
      changes.disconnect();
      changes.observe(row, { attributes: true, attributeFilter: ['data-expanded', 'data-selected', 'data-state', 'aria-pressed', 'inert', 'data-active', 'disabled', 'aria-disabled', 'data-disabled'] });
      changes.observe(row.parentElement!, { childList: true, attributes: true, attributeFilter: ['inert'] });
      if (typeof ResizeObserver !== 'undefined') {
        resize?.disconnect();
        initialResize = true;
        resize ??= new ResizeObserver(() => {
          if (!initialResize) position(true);
          initialResize = false;
        });
        resize.observe(row);
        resize.observe(row.parentElement!);
      }
    }

    host.addEventListener('pointerover', enter);
    host.addEventListener('pointerleave', clear);
    host.addEventListener('pointercancel', clear);
    keys.addEventListener('keydown', clear, true);
    return () => {
      host.removeEventListener('pointerover', enter);
      host.removeEventListener('pointerleave', clear);
      host.removeEventListener('pointercancel', clear);
      keys.removeEventListener('keydown', clear, true);
      delete host.dataset.hoverList;
      clear();
    };
  }, [ref, place, hide, reduced, selector]);
  return pill;
}
