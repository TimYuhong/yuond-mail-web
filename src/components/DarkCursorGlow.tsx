import { useEffect, useRef } from 'react';
import { useQuietMotion } from '../lib/quietMotion';
import { useTheme } from 'next-themes';

export function DarkCursorGlow() {
  const { resolvedTheme } = useTheme();
  const quiet = useQuietMotion();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const glow = ref.current;
    if (!glow || resolvedTheme !== 'dark' || quiet) return;

    const media = window.matchMedia(
      '(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)',
    );
    let frame = 0;
    let x = 0;
    let y = 0;
    let painted = false;
    let lastX = -1;
    let lastY = -1;

    const hide = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      if (!painted) return;
      painted = false;
      glow.style.opacity = '0';
    };

    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return hide();
      x = event.clientX;
      y = event.clientY;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (painted && x === lastX && y === lastY) return;
        lastX = x;
        lastY = y;
        glow.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
        if (!painted) {
          painted = true;
          glow.style.opacity = '1';
        }
      });
    };

    function syncPointer() {
      hide();
      if (media.matches) window.addEventListener('pointermove', move, { passive: true });
      else window.removeEventListener('pointermove', move);
    }

    syncPointer();
    media.addEventListener('change', syncPointer);
    document.documentElement.addEventListener('pointerleave', hide);
    window.addEventListener('pointercancel', hide);
    window.addEventListener('blur', hide);
    document.addEventListener('visibilitychange', hide);
    return () => {
      hide();
      media.removeEventListener('change', syncPointer);
      window.removeEventListener('pointermove', move);
      document.documentElement.removeEventListener('pointerleave', hide);
      window.removeEventListener('pointercancel', hide);
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [resolvedTheme, quiet]);

  return <div ref={ref} aria-hidden="true" className="op-cursor-glow" />;
}
