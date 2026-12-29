import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { animate } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import './SlidingSegments.css';

type Props = ComponentPropsWithoutRef<'div'> & { selection: string | number };
type Box = { x: number; y: number; width: number; height: number };

export function SlidingSegments({ selection, children, ...props }: Props) {
  const group = useRef<HTMLDivElement>(null);
  const plate = useRef<HTMLSpanElement>(null);
  const previous = useRef<Props['selection'] | null>(null);
  const painted = useRef<Box | null>(null);
  const reduced = usePrefersReducedMotion();

  useLayoutEffect(() => {
    const root = group.current!;
    const indicator = plate.current!;
    const active = root.querySelector<HTMLButtonElement>(
      ':scope > .op-seg-tab:is([aria-checked="true"], [aria-selected="true"], [aria-pressed="true"])'
    );
    if (!active) {
      indicator.hidden = true;
      painted.current = previous.current = null;
      return;
    }

    let animation: { stop: () => void } | undefined;
    let last: Box | undefined;
    function place(button: HTMLButtonElement, slide = false) {
      // Both elements share a positioned parent. Viewport rects would apply
      // an ancestor's zoom or transform a second time, including inside dialogs.
      const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = button;
      if (last && last.x === x && last.y === y && last.width === width && last.height === height) return;
      animation?.stop();
      if (!width || !height) {
        indicator.hidden = true;
        painted.current = null;
        last = undefined;
        return;
      }
      const target = { x, y, width, height };
      last = target;
      const from = painted.current;
      indicator.hidden = false;
      Object.assign(indicator.style, {
        left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`,
        borderRadius: getComputedStyle(button).borderRadius, transform: 'none',
      });
      if (!slide || !from || from.y !== y || from.height !== height) {
        painted.current = target;
        return;
      }
      // Animate only the decoration. Interrupted slides resume from the painted
      // position, and the resting plate never retains an animation transform.
      const draw = (progress: number) => {
        const left = x + (from.x - x) * (1 - progress);
        const size = width + (from.width - width) * (1 - progress);
        painted.current = { x: left, y, width: size, height };
        indicator.style.transform = progress === 1 ? 'none'
          : `translateX(${left - x}px) scaleX(${size / width})`;
      };
      draw(0);
      animation = animate(0, 1, {
        type: 'spring', duration: 0.33, bounce: 0.16,
        onUpdate: draw, onComplete: () => draw(1),
      });
    }

    place(active, !reduced && previous.current !== null && previous.current !== selection);
    previous.current = selection;
    const observer = new ResizeObserver(() => place(active));
    observer.observe(root);
    root.querySelectorAll(':scope > .op-seg-tab').forEach(button => observer.observe(button));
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
