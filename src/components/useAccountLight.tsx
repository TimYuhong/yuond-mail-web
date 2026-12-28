import { type PointerEvent, useRef } from 'react';
import './account-light.css';

export function useAccountLight() {
  const lightRef = useRef<HTMLDivElement>(null);

  const moveLight = (event: PointerEvent<HTMLElement>) => {
    const light = lightRef.current;
    if (!light || event.pointerType !== 'mouse') return;
    const rect = light.getBoundingClientRect();
    if (!rect.width) return;
    light.style.setProperty('--light-x', `${event.clientX - rect.left}px`);
    light.style.setProperty('--light-y', `${event.clientY - rect.top}px`);
    if (!light.hasAttribute('data-active')) light.setAttribute('data-active', '');
  };

  const hideLight = () => lightRef.current?.removeAttribute('data-active');

  return {
    handlers: {
      onPointerEnter: moveLight,
      onPointerMove: moveLight,
      onPointerLeave: hideLight,
      onPointerCancel: hideLight,
    },
    light: <div ref={lightRef} className="account-list-light" aria-hidden="true" />,
  };
}
