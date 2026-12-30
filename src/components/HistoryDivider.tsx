import { memo, useLayoutEffect, useRef } from 'react';
import { readPreference, writePreference } from '@/lib/preferenceStorage';

const key = 'yuond:inbox-list-width';
const minList = 276;
const maxList = 760;
const minReader = 320;

// Apply only geometry during pointer movement. Do not re-render the mail
// tree or write the preference on each pointer event.
export const HistoryDivider = memo(function HistoryDivider() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const handle = ref.current!;
    const grid = handle.parentElement!;
    const panel = handle.previousElementSibling as HTMLElement;
    const saved = Number(readPreference(key));
    let drag: { id: number; start: number; width: number; max: number; before: string } | null = null;
    let frame = 0;
    const max = () => Math.max(minList, Math.min(maxList, grid.clientWidth - handle.offsetWidth - minReader));
    const set = (width: number) => grid.style.setProperty('--history-width', width + 'px');
    const reset = () => {
      grid.style.removeProperty('--history-width');
      writePreference(key, '');
    };
    const measure = () => {
      if (!handle.offsetWidth) return;
      handle.setAttribute('aria-valuenow', String(panel.offsetWidth));
      handle.setAttribute('aria-valuemax', String(max()));
    };
    const start = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, start: event.clientX, width: panel.offsetWidth,
        max: max(), before: grid.style.getPropertyValue('--history-width') };
      handle.dataset.dragging = '';
    };
    const move = (event: PointerEvent) => {
      if (!drag || drag.id !== event.pointerId) return;
      const width = Math.round(Math.max(minList, Math.min(drag.max, drag.width + event.clientX - drag.start)));
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => set(width));
    };
    const finish = (event: PointerEvent) => {
      if (!drag || drag.id !== event.pointerId) return;
      cancelAnimationFrame(frame);
      if (event.type === 'pointerup' && event.clientX !== drag.start) {
        const width = Math.round(Math.max(minList, Math.min(drag.max, drag.width + event.clientX - drag.start)));
        set(width);
        writePreference(key, String(width));
      } else grid.style.setProperty('--history-width', drag.before);
      delete handle.dataset.dragging;
      drag = null;
    };
    const adjust = (event: KeyboardEvent) => {
      if (event.altKey || event.metaKey || event.ctrlKey || drag) return;
      if (event.key === 'Enter') return reset();
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const delta = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 48 : 16);
      const width = event.key === 'Home' ? minList : event.key === 'End' ? max()
        : Math.min(max(), Math.max(minList, panel.offsetWidth + delta));
      set(width);
      writePreference(key, String(width));
    };
    if (saved >= minList && saved <= maxList) set(saved);
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    observer.observe(grid);
    handle.addEventListener('pointerdown', start);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('lostpointercapture', finish);
    handle.addEventListener('keydown', adjust);
    handle.addEventListener('dblclick', reset);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      handle.removeEventListener('pointerdown', start);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('lostpointercapture', finish);
      handle.removeEventListener('keydown', adjust);
      handle.removeEventListener('dblclick', reset);
    };
  }, []);
  return (
    <div ref={ref} role="separator" aria-label="调整来信列表宽度" aria-controls="inbox-history"
      title="拖动或按左右键调整宽度，双击或按回车恢复" tabIndex={0}
      aria-orientation="vertical" aria-valuemin={minList} className="history-divider" />
  );
});
