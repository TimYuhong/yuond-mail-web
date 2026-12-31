import { watchVisibility } from '../../lib/visibleMotion';
import usePrefersReducedMotion from '../../lib/usePrefersReducedMotion';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Skeleton } from '../../components/ui/skeleton';
import { CHART_TOKENS, createBaseChartOption } from '../tokens/chart.js';
import SectionCardHeading from './SectionCardHeading.jsx';

// Panel code stays light until a plot approaches the viewport. The feature
// entry points share the renderer and tooltip but a pie needs no grid or bars.
const loaders = {
  pie: () => import('./charts/distribution.js'),
  latency: () => import('./charts/latency.js'),
  delivery: () => import('./charts/delivery.js'),
};

/**
 * Reusable ECharts SVG Card Pattern (Chart Norm A - Generic Reusable Spec).
 *
 * Standards enforced:
 * - SVG renderer (`renderer: 'svg'`) for crisp retina scaling
 * - ResizeObserver auto-reflow + clean `dispose()` teardown
 * - Automatic `prefers-reduced-motion` detection (including live media changes)
 * - Mandatory "演示数据" badge when `isDemoData` is true
 *
 * @param {Object} props
 * @param {string} props.title
 * @param {string} [props.subtitle]
 * @param {Record<string, any>} props.option
 * @param {number} [props.height=240]
 * @param {boolean} [props.isDemoData=false]
 * @param {boolean} [props.reducedMotion]
 * @param {import('react').ReactNode} [props.headerSlot]
 * @param {string} [props.footerNote]
 * @param {string} [props.className]
 */
export default function EChartCard({
  title,
  subtitle,
  option,
  height = 240,
  isDemoData = false,
  reducedMotion,
  headerSlot,
  footerNote,
  className = '',
}) {
  const containerRef = useRef(null);
  const kind = option.series?.some(series => series.type === 'pie') ? 'pie'
    : option.legend ? 'latency' : 'delivery';
  const [status, setStatus] = useState('loading');
  const [attempt, setAttempt] = useState(0);
  const updateRef = useRef(null);
  const effectiveReducedMotion = usePrefersReducedMotion() || reducedMotion === true;
  const [isDark, setIsDark] = useState(() =>
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false
  );

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const syncTheme = () => setIsDark(document.documentElement.classList.contains('dark'));
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;

    // Keep the measured slot and the last SVG while offscreen. Only the
    // latest snapshot matters when a card scrolls back into view.
    let near = typeof IntersectionObserver === 'undefined';
    let visible = false;
    let chart = null;
    let init = null;
    let requested = false;
    setStatus('loading');
    let frame = 0;
    let pending = null;
    let disposed = false;
    const schedule = () => {
      if (disposed || document.hidden || !near || frame) return;
      if (!init) {
        if (requested) return;
        requested = true;
        loaders[kind]().then(runtime => {
          if (disposed) return;
          init = runtime.init;
          schedule();
        }).catch(() => {
          if (!disposed) setStatus('error');
        });
        return;
      }
      if (!visible) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!visible || document.hidden || disposed) return;
        const width = el.clientWidth;
        const height = el.clientHeight;
        if (!width || !height) return;
        if (!chart) {
          chart = init(el, null, { renderer: CHART_TOKENS.renderer, width, height });
          setStatus('ready');
        } else if (chart.getWidth() !== width || chart.getHeight() !== height) {
          chart.resize({ width, height });
        }
        if (pending) {
          const { option, settings } = pending;
          pending = null;
          chart.setOption(createBaseChartOption(option, settings), { notMerge: true });
        }
      });
    };
    updateRef.current = (option, settings) => {
      pending = { option, settings };
      schedule();
    };
    const visibility = near ? null : new IntersectionObserver(entries => {
      near = entries[entries.length - 1].isIntersecting;
      if (near) schedule();
    }, { rootMargin: '240px 0px' });
    visibility?.observe(el);
    const stopWatching = watchVisibility(el, active => {
      visible = active;
      if (active) schedule();
      else {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    if (observer) observer.observe(el);
    else window.addEventListener('resize', schedule);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      visibility?.disconnect();
      stopWatching();
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', schedule);
      updateRef.current = null;
      chart?.dispose();
    };
  }, [kind, attempt]);

  useEffect(() => {
    updateRef.current?.(option, { reducedMotion: effectiveReducedMotion, dark: isDark });
  }, [option, effectiveReducedMotion, isDark, kind, attempt]);

  return (
    <article
      className={`console-lift rounded-[var(--ds-radius-card)] border p-[var(--ds-space-5)] transition-[border-color,box-shadow] duration-150 hover:border-[var(--ds-border-hover)] hover:shadow-[var(--ds-shadow-card-hover)] ${className}`}
      style={{
        backgroundColor: 'var(--ds-surface-card)',
        borderColor: 'var(--ds-border-default)',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <SectionCardHeading
        title={title}
        subtitle={subtitle}
        badge={isDemoData ? '演示数据' : undefined}
        rightSlot={headerSlot}
      />
      <div className="relative mt-4 w-full" style={{ height }} aria-busy={status === 'loading'}>
        <div ref={containerRef} className="h-full w-full" role="img" aria-label={title} />
        {status === 'loading' && (
          <Skeleton aria-hidden="true" className="absolute inset-0 motion-reduce:animate-none" />
        )}
        {status === 'error' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs text-[var(--op-text-3)]">
            <span role="alert">图表资源加载失败</span>
            <Button type="button" size="xs" variant="outline" onClick={() => setAttempt(n => n + 1)}>重新加载</Button>
          </div>
        )}
      </div>
      {footerNote ? (
        <p
          className="mt-3 text-[11px]"
          style={{ color: 'var(--ds-text-muted)' }}
        >
          {footerNote}
        </p>
      ) : null}
    </article>
  );
}
