import { useId, useLayoutEffect, useRef } from 'react';

const DURATION = 840;
const BLEED = 8;

function liquidOutline(width: number, height: number, ms: number) {
  // Expand the straight section, keeping the end caps circular even at launch.
  const t = Math.min(ms / 270, 1) - 1;
  const radius = (height - 1) / 2;
  const span = (width - height) * (1 + 2 * t ** 3 + t ** 2);
  const left = BLEED + (width - span) / 2;
  const right = left + span;
  const top = BLEED + 0.5;
  const bottom = top + 2 * radius;
  const amplitude = 3.8 * Math.min(ms / 115, 1) * (1 - ms / DURATION) ** 1.35;
  const cycles = Math.max(2, span / 61);
  const steps = Math.ceil(cycles * 8);

  // Hundredths of a CSS pixel keep the same contour while reducing the
  // path text parsed twice per frame by the SVG stroke and CSS clip path.
  const px = (value: number) => Math.round(value * 100) / 100;

  // Two travelling waves, with a weaker reflection and different phases per rim.
  function edge(y: number, direction: number) {
    const phase = direction === 1 ? 0 : 1.7;
    const dx = direction * span / steps;
    const start = direction === 1 ? left : right;
    let d = '';
    let previous = y;
    for (let i = 0; i < steps; i++) {
      const u = i / steps;
      const distance = Math.hypot(u - 0.5, 0.04);
      const angle = 2 * Math.PI * cycles * distance;
      const wave = 0.72 * Math.sin(angle - ms * 0.021 + phase + u * 2)
        + 0.28 * Math.sin(angle * 1.6 + ms * 0.016 + phase);
      // Most of the ripple energy collects near the two ends of the island.
      const strength = 0.58 + 0.6 * Math.abs(2 * u - 1);
      const next = y + amplitude * strength * Math.min(1, i / 3, (steps - 1 - i) / 3) * wave;
      const x = start + i * dx;
      d += `Q${px(x)} ${px(previous)} ${px(x + dx / 2)} ${px((previous + next) / 2)}`;
      previous = next;
    }
    return d + `L${start + direction * span} ${y}`;
  }

  const cap = `A${radius} ${radius} 0 0 1`;
  return `M${left} ${top}${edge(top, 1)}${cap} ${right} ${bottom}`
    + `${edge(bottom, -1)}${cap} ${left} ${top}Z`;
}

export function MailIslandSurface({ reducedMotion }: { reducedMotion: boolean }) {
  const surface = useRef<HTMLSpanElement>(null);
  const outline = useRef<SVGPathElement>(null);
  const settled = useRef(false);
  const id = useId();

  useLayoutEffect(() => {
    const node = surface.current;
    const path = outline.current;
    if (reducedMotion || document.hidden) settled.current = true;
    if (settled.current || !node || !path) return;

    const start = performance.now();
    let frame: number;
    let { width, height } = node.getBoundingClientRect();
    const draw = (ms: number) => {
      const d = liquidOutline(width, height, ms);
      path.setAttribute('d', d);
      node.style.setProperty('--arrival-shape', `path("${d}")`);
    };

    // Sender and OTP can arrive mid-wave. Refit before paint without restarting.
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width && entry.contentRect.height === height) return;
      ({ width, height } = entry.contentRect);
      draw(Math.min(performance.now() - start, DURATION));
    });
    const stop = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      cancelAnimationFrame(frame);
      observer.disconnect();
      delete node.dataset.liquid;
      node.style.removeProperty('--arrival-bleed');
      node.style.removeProperty('--arrival-shape');
      path.removeAttribute('d');
    };
    const onVisibility = () => {
      if (document.hidden) {
        settled.current = true;
        stop();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    const tick = (now: number) => {
      const elapsed = Math.max(0, now - start);
      if (elapsed >= DURATION) {
        settled.current = true;
        return stop();
      }
      draw(elapsed);
      frame = requestAnimationFrame(tick);
    };
    node.style.setProperty('--arrival-bleed', `${-BLEED}px`);
    node.dataset.liquid = '';
    observer.observe(node);
    tick(start);
    return stop;
  }, [reducedMotion]);

  return (
    <span ref={surface} className="op-mail-surface" aria-hidden="true">
      <svg focusable="false">
        <defs>
          <path id={id} ref={outline} />
          <linearGradient id={`${id}-glint`} x2="100%" y2="15%">
            <stop stopColor="white" stopOpacity=".85" />
            <stop offset=".28" stopColor="#ffaeb8" stopOpacity=".36" />
            <stop offset=".65" stopColor="white" stopOpacity=".65" />
            <stop offset=".85" stopColor="#ffc0c6" stopOpacity=".46" />
            <stop offset="1" stopColor="white" stopOpacity=".85" />
          </linearGradient>
        </defs>
        <use href={`#${id}`} stroke="var(--arrival-edge)" strokeWidth="1.5" />
        <use href={`#${id}`} stroke={`url(#${id}-glint)`} strokeWidth="2" />
        <use className="op-arrival-spark" href={`#${id}`} stroke="white" strokeWidth="3.6"
          strokeLinecap="round" strokeDasharray=".1 9 .1 27 .1 96 .1 233" />
      </svg>
    </span>
  );
}
