import { useEffect, useRef } from 'react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import './login-backdrop.css';

type Pulse = { x: number; y: number; start: number; click: boolean };
const DRIFT = 14;

export function LoginBackdrop() {
  const layerRef = useRef<HTMLDivElement>(null);
  const reduced = usePrefersReducedMotion();

  useEffect(() => {
    const layer = layerRef.current;
    const host = layer?.parentElement;
    const canvas = layer?.querySelector('canvas');
    const ctx = canvas?.getContext('2d');
    if (!layer || !host || !canvas || !ctx) return;

    let width = 0;
    let height = 0;
    let size = 44;
    let time = 0;
    let last = 0;
    let frame = 0;
    const pulses: Pulse[] = [];

    const paint = () => {
      const drift = time * DRIFT;
      const left = Math.floor(-drift / size);
      const top = Math.floor(drift / size);
      ctx.clearRect(0, 0, width, height);
      ctx.beginPath();
      for (let x = left * size + drift; x <= width; x += size) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
      }
      for (let y = top * size - drift; y <= height; y += size) {
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
      }
      ctx.strokeStyle = '#a29483';
      ctx.globalAlpha = 0.17;
      ctx.stroke();
      ctx.fillStyle = '#e88350';

      // Seed by grid coordinates so the highlights travel with their cells.
      for (let i = left; i * size + drift < width; i++) {
        for (let j = top; j * size - drift < height; j++) {
          const hash = Math.imul(i, 73856093) ^ Math.imul(j, 19349663);
          const seed = hash ^ (hash >>> 16);
          if ((seed & 15) > 2) continue;
          const phase = (seed >>> 8) % 997;
          const wave = Math.sin(phase + time * (0.65 + (phase % 7) * 0.08));
          if (wave <= 0.25) continue;
          ctx.globalAlpha = 0.15 * (wave - 0.25) ** 2;
          ctx.fillRect(i * size + drift, j * size - drift, size, size);
        }
      }

      // Only visit the neighborhood of each ripple, even on large displays.
      for (let k = pulses.length - 1; k >= 0; k--) {
        const pulse = pulses[k];
        const age = (time - pulse.start) / (pulse.click ? 1.05 : 0.62);
        if (age >= 1) {
          pulses.splice(k, 1);
          continue;
        }
        const radius = (pulse.click ? 5 : 1.65) * age * (2 - age);
        const reach = Math.ceil(radius + 1);
        const col = Math.floor(pulse.x);
        const row = Math.floor(pulse.y);
        for (let i = col - reach; i <= col + reach; i++) {
          for (let j = row - reach; j <= row + reach; j++) {
            const distance = Math.hypot(i + 0.5 - pulse.x, j + 0.5 - pulse.y);
            const ring = Math.max(0, 1 - Math.abs(distance - radius));
            const core = Math.max(0, 1 - distance / 1.35);
            const light = pulse.click ? ring * 0.34 : core * 0.18 + ring * 0.045;
            if (!light) continue;
            ctx.globalAlpha = light * (1 - age) ** 1.5;
            ctx.fillRect(i * size + drift, j * size - drift, size, size);
          }
        }
      }
    };

    const resize = () => {
      width = Math.max(1, layer.clientWidth);
      height = Math.max(1, layer.clientHeight);
      size = width < 600 ? 42 : width < 1600 ? 46 : 48;
      const ratio = Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(3_600_000 / (width * height)));
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
      paint();
    };

    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < 1000 / 30 - 0.5) return;
      time += Math.min(0.08, (now - last) / 1000);
      last = now;
      paint();
    };
    const syncPlayback = () => {
      cancelAnimationFrame(frame);
      layer.toggleAttribute('data-paused', document.hidden || reduced);
      if (document.hidden || reduced) return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    };

    const illuminate = (event: MouseEvent) => {
      const click = event.type === 'click';
      if (reduced || document.hidden || (click && !event.detail)) return;
      if (!click && 'pointerType' in event && event.pointerType === 'touch') return;
      if (event.target instanceof Element && event.target.closest('form, input, button, a, label, [role="button"]')) return;
      const rect = layer.getBoundingClientRect();
      const x = (event.clientX - rect.left - time * DRIFT) / size;
      const y = (event.clientY - rect.top + time * DRIFT) / size;
      const prev = pulses[pulses.length - 1];
      if (!click && prev && time - prev.start < 0.12 && Math.hypot(x - prev.x, y - prev.y) < 0.55) return;
      pulses.push({ x, y, start: time, click });
      if (pulses.length > 18) pulses.shift();
    };

    // Keep the absolute layer behind the visible part of a short, scrollable login.
    const syncScroll = () => {
      const limit = host.scrollHeight - host.clientHeight;
      layer.style.top = `${Math.min(limit, Math.max(0, host.scrollTop))}px`;
    };
    const observer = new ResizeObserver(resize);
    observer.observe(layer);
    syncScroll();
    resize();
    syncPlayback();
    host.addEventListener('scroll', syncScroll, { passive: true });
    host.addEventListener('pointermove', illuminate, { passive: true });
    host.addEventListener('click', illuminate, { passive: true });
    document.addEventListener('visibilitychange', syncPlayback);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      host.removeEventListener('scroll', syncScroll);
      host.removeEventListener('pointermove', illuminate);
      host.removeEventListener('click', illuminate);
      document.removeEventListener('visibilitychange', syncPlayback);
    };
  }, [reduced]);

  return (
    <div ref={layerRef} className="ym-login-backdrop" aria-hidden="true">
      <canvas />
    </div>
  );
}
