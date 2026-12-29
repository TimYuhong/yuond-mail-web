import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { animate } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import './SlidingSegments.css';

type Props = ComponentPropsWithoutRef<'div'> & { selection: string | number };

export function SlidingSegments({ selection, children, ...props }: Props) {
  const group = useRef<HTMLDivElement>(null);
  const plate = useRef<HTMLSpanElement>(null);
  const previous = useRef<Props['selection'] | null>(null);
  const reduced = usePrefersReducedMotion();

  useLayoutEffect(() => {
    const root = group.current!;
    const indicator = plate.current!;
    const active = root.querySelector<HTMLButtonElement>(
      '.op-seg-tab:is([aria-checked="true"], [aria-selected="true"], [aria-pressed="true"])'
    );
    if (!active) {
      indicator.hidden = true;
      previous.current = null;
      return;
    }

    let animation: { stop: () => void } | undefined;
    let lastBox: { x: number; y: number; width: number; height: number } | undefined;
    const place = (slide = false) => {
      // Measure in the scrollable group's own coordinates. The plate scrolls with the buttons.
      const box = active.getBoundingClientRect();
      if (!box.width) {
        animation?.stop();
        lastBox = undefined;
        indicator.hidden = true;
        return;
      }
      const origin = root.getBoundingClientRect();
      const x = box.left - origin.left + root.scrollLeft - root.clientLeft;
      const y = box.top - origin.top + root.scrollTop - root.clientTop;
      // Ignore the observer's initial callback without interrupting a slide.
      if (lastBox && lastBox.x === x && lastBox.y === y &&
          lastBox.width === box.width && lastBox.height === box.height) return;
      lastBox = { x, y, width: box.width, height: box.height };
      const before = slide ? indicator.getBoundingClientRect() : null;
      const borderRadius = getComputedStyle(active).borderRadius;
      animation?.stop();
      indicator.hidden = false;
      Object.assign(indicator.style, {
        left: `${x}px`, top: `${y}px`, width: `${box.width}px`, height: `${box.height}px`,
        borderRadius, transform: 'none',
      });
      if (before?.width) {
        // Invert only the decoration, starting from the currently painted frame on interruption.
        const from = `translateX(${before.left - box.left}px) scaleX(${before.width / box.width})`;
        indicator.style.transform = from;
        animation = animate(indicator, { transform: [from, 'translateX(0px) scaleX(1)'] }, {
          type: 'spring', duration: 0.33, bounce: 0.16,
        });
      }
    };

    place(!reduced && previous.current !== null && previous.current !== selection);
    previous.current = selection;
    const observer = new ResizeObserver(() => place());
    observer.observe(root);
    root.querySelectorAll('.op-seg-tab').forEach((button) => observer.observe(button));
    return () => {
      observer.disconnect();
      animation?.stop();
    };
  }, [selection, reduced]);

  return (
    <div {...props} ref={group} data-sliding-segments="">
      {children}
      <span ref={plate} className="op-seg-plate" aria-hidden="true" />
    </div>
  );
}
