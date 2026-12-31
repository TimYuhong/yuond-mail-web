import { animateSingleValue, motion } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useLayoutEffect, useRef } from 'react';
import './mail-active-background.css';

const ACTIVE_SPRING = { type: 'spring' as const, stiffness: 540, damping: 44, mass: 0.7 };

// A mailbox selection moves within one table, so all rows have the same
// width. Sample just the two rows after layout and before the folds resize.
// Carry the spring offset through interruptions without reading computed
// transforms (which would synchronously lay out the table on every click).
export function useMailboxHighlight(selected: number | null, reduced: boolean) {
  const pending = useRef<{ source: Element; target: HTMLElement } | null>(null);
  const offset = useRef({ y: 0, scale: 1 });
  const observer = useRef<ResizeObserver | null>(null);
  const stop = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const measure = new ResizeObserver(() => {
      measure.disconnect();
      const move = pending.current;
      pending.current = null;
      if (!move?.source.isConnected) return;
      const active = move.target.querySelector<HTMLElement>('.inbox-message-active-bg');
      if (!active) return;
      const a = move.source.getBoundingClientRect();
      const b = move.target.getBoundingClientRect();
      if (!a.height || !b.height) return;
      const y = a.top - b.top + (a.height - b.height) / 2 + offset.current.y;
      const scale = a.height * offset.current.scale / b.height;
      const draw = (remaining: number) => {
        const position = offset.current;
        position.y = y * remaining;
        position.scale = 1 + (scale - 1) * remaining;
        active.style.transform = remaining
          ? `translateY(${position.y}px) scaleY(${position.scale})` : '';
      };
      draw(1);
      const spring = animateSingleValue(1, 0, { ...ACTIVE_SPRING, onUpdate: draw });
      stop.current = () => {
        spring.stop();
        active.style.transform = '';
      };
    });
    observer.current = measure;
    return () => measure.disconnect();
  }, []);

  useLayoutEffect(() => {
    const move = pending.current;
    if (!reduced && move && String(selected) === move.target.dataset.aliasRow) {
      observer.current?.observe(move.target);
    } else {
      pending.current = null;
      offset.current = { y: 0, scale: 1 };
    }
    return () => {
      observer.current?.disconnect();
      stop.current?.();
      stop.current = null;
    };
  }, [selected, reduced]);

  return (previous: Element | null, trigger?: HTMLElement) => {
    const source = previous?.previousElementSibling;
    const target = trigger?.closest<HTMLElement>('tr[data-alias-row]');
    pending.current = source && target && source !== target ? { source, target } : null;
  };
}

// Only the selected row participates in projection. A drawer can be open over
// the inbox or a directory, so their moving backgrounds must never cross.
export function MailActiveBackground({ scope }: { scope: 'drawer' | 'history' | 'mailbox' | 'folder' }) {
  const reduced = usePrefersReducedMotion();
  if (scope === 'mailbox') return <span aria-hidden="true" className="inbox-message-active-bg" />;
  return (
    <motion.span
      aria-hidden="true"
      layoutId={`mail-active-${scope}`}
      className="inbox-message-active-bg"
      transition={reduced ? { duration: 0 } : ACTIVE_SPRING}
    />
  );
}
