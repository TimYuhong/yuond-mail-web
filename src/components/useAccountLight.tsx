import { useEffect, useRef, type PointerEvent } from 'react';
import './account-light.css';

// A high-polling mouse can deliver several updates per paint. Only the latest
// position is relevant, including when the card has moved under the pointer.
export function useAccountLight() {
  const lightRef = useRef<HTMLDivElement>(null);
  const pointer = useRef({ x: 0, y: 0, frame: 0 });

  useEffect(() => {
    const state = pointer.current;
    return () => cancelAnimationFrame(state.frame);
  }, []);

  const moveLight = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'mouse' || !lightRef.current) return;
    const state = pointer.current;
    state.x = event.clientX;
    state.y = event.clientY;
    if (state.frame) return;
    state.frame = requestAnimationFrame(() => {
      state.frame = 0;
      const light = lightRef.current;
      if (!light || document.documentElement.matches('.dark, [data-quiet]')) return;
      const rect = light.getBoundingClientRect();
      if (!rect.width) return;
      const spot = light.firstElementChild as HTMLElement;
      spot.style.transform = `translate3d(${state.x - rect.left}px, ${state.y - rect.top}px, 0)`;
      if (!light.hasAttribute('data-active')) light.setAttribute('data-active', '');
    });
  };

  const hideLight = () => {
    cancelAnimationFrame(pointer.current.frame);
    pointer.current.frame = 0;
    lightRef.current?.removeAttribute('data-active');
  };

  return {
    handlers: {
      onPointerEnter: moveLight,
      onPointerMove: moveLight,
      onPointerLeave: hideLight,
      onPointerCancel: hideLight,
    },
    light: <div ref={lightRef} className="account-list-light" aria-hidden="true"><span /></div>,
  };
}
