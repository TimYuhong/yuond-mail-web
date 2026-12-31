import { useCallback, useRef } from 'react';
import { animateSingleValue, motion, useMotionValue } from 'motion/react';

const HOVER_SPRING = { type: 'spring' as const, stiffness: 420, damping: 32, mass: 0.5 };
export type PillBox = { x: number; y: number; width: number; height: number };

// Sidebar and list rows share one moving surface per container. Moving across
// descendants never changes React state or re-renders the list.
export function useHoverPill(className = '', tag: 'span' | 'li' | 'div' = 'span') {
  const ref = useRef<HTMLElement | null>(null);
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const destination = useRef<PillBox | null>(null);
  const hide = useCallback(() => {
    x.stop();
    y.stop();
    if (ref.current) ref.current.hidden = true;
  }, [x, y]);

  const place = useCallback((box: PillBox, instant: boolean) => {
    const pill = ref.current;
    if (!pill) return;
    const width = box.width + 'px';
    const height = box.height + 'px';
    if (pill.style.width !== width) pill.style.width = width;
    if (pill.style.height !== height) pill.style.height = height;
    // Most rows share one axis. Don't restart its spring when only the
    // other coordinate changes, including during a rapid direction change.
    const previous = destination.current;
    const jump = pill.hidden || instant;
    if (jump) {
      if (x.get() !== box.x || x.isAnimating()) x.jump(box.x);
      if (y.get() !== box.y || y.isAnimating()) y.jump(box.y);
    } else {
      if (previous?.x !== box.x) animateSingleValue(x, box.x, HOVER_SPRING);
      if (previous?.y !== box.y) animateSingleValue(y, box.y, HOVER_SPRING);
    }
    destination.current = box;
    if (pill.hidden) pill.hidden = false;
  }, [x, y]);

  const bind = useCallback((el: HTMLElement | null) => { ref.current = el; }, []);
  const Surface = tag === 'li' ? motion.li : tag === 'div' ? motion.div : motion.span;
  const pill = (
    <Surface ref={bind} hidden aria-hidden="true"
      className={`pointer-events-none absolute top-0 left-0 z-0 rounded-[8px] will-change-transform ${className}`}
      style={{ backgroundColor: 'var(--op-nav-hover-bg)', x, y }} />
  );
  return { ref, pill, place, hide };
}
