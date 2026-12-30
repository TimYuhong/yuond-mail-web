import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { spring } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import './SlidingSegments.css';

type Props = ComponentPropsWithoutRef<'div'> & { selection: string | number };
type Box = { x: number; y: number; width: number; height: number };

// Sample the existing spring once. The browser can then interpolate the
// decoration on the compositor while React commits the filtered rows.
const duration = 330;
const progress = (() => {
  const curve = spring({ duration, bounce: 0.16, keyframes: [0, 1] });
  return Array.from({ length: 34 }, (_, i) => curve.next(i * 10).value);
})();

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

    let animation: Animation | undefined;
    const interrupt = () => {
      if (!animation) return;
      const box = painted.current;
      if (box && animation.playState !== 'finished') {
        // Coordinates stay relative to the plate even in a scaled dialog.
        const style = getComputedStyle(indicator).transform;
        if (style !== 'none') {
          const matrix = new DOMMatrixReadOnly(style);
          painted.current = { ...box, x: box.x + matrix.m41, width: box.width * matrix.a };
        }
      }
      animation.cancel();
      animation = undefined;
    };
    let last: Box | undefined;
    let reveal = true;
    function place(button: HTMLButtonElement, slide = false) {
      // Both elements share a positioned parent. Viewport rects would apply
      // an ancestor's zoom or transform a second time, including inside dialogs.
      const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = button;
      if (last && last.x === x && last.y === y && last.width === width && last.height === height) return;
      interrupt();
      if (!width || !height) {
        indicator.hidden = true;
        painted.current = null;
        last = undefined;
        return;
      }
      const target = { x, y, width, height };
      last = target;
      const from = painted.current;
      const borderRadius = getComputedStyle(button).borderRadius;
      // Collect all scroll geometry before updating the plate. Reading it
      // afterwards would synchronously flush the just-written styles.
      if (reveal) {
        reveal = false;
        const visible = root.clientWidth;
        const left = root.scrollLeft;
        if (x < left) root.scrollLeft = x;
        else if (x + width > left + visible) root.scrollLeft = x + width - visible;
      }
      indicator.hidden = false;
      Object.assign(indicator.style, {
        left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`,
        borderRadius,
      });
      painted.current = target;
      if (!slide || !from || from.y !== y || from.height !== height || !indicator.animate) return;
      animation = indicator.animate(progress.map(p => ({
        transform: `translateX(${(from.x - x) * (1 - p)}px) scaleX(${1 + (from.width / width - 1) * (1 - p)})`,
      })), { duration, easing: 'linear' });
    }

    // Each new observation delivers geometry after layout, before paint.
    // Reading it during React's commit would force the pending table (up
    // to 50 rows) through layout just to move this one small decoration.
    const slide = !reduced && previous.current !== null && previous.current !== selection;
    previous.current = selection;
    if (typeof ResizeObserver === 'undefined') {
      place(active, slide);
      const resize = () => place(active);
      window.addEventListener('resize', resize);
      return () => {
        window.removeEventListener('resize', resize);
        interrupt();
      };
    }
    const observer = new ResizeObserver(() => place(active, reveal && slide));
    observer.observe(root);
    root.querySelectorAll(':scope > .op-seg-tab').forEach(button => observer.observe(button));
    return () => {
      observer.disconnect();
      interrupt();
    };
  }, [selection, reduced]);

  return (
    <div {...props} ref={group} data-sliding-segments="">
      {children}
      <span ref={plate} className="op-seg-plate" aria-hidden="true" />
    </div>
  );
}
