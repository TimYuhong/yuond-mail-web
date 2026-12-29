import usePrefersReducedMotion from '../../lib/usePrefersReducedMotion';
import { useEffect, useRef, useState } from 'react';
import { init, use } from 'echarts/core';
import { BarChart, PieChart, ScatterChart } from 'echarts/charts';
import {
  GraphicComponent, GridComponent, LegendComponent, MarkLineComponent, TitleComponent, TooltipComponent,
} from 'echarts/components';
import { LabelLayout } from 'echarts/features';
import { SVGRenderer } from 'echarts/renderers';
import { CHART_TOKENS, createBaseChartOption } from '../tokens/chart.js';
import SectionCardHeading from './SectionCardHeading.jsx';

// Keep this list in sync with DeliveryCharts and PerformanceCharts.
use([
  SVGRenderer, BarChart, PieChart, ScatterChart, GridComponent, GraphicComponent,
  LegendComponent, MarkLineComponent, TitleComponent, TooltipComponent, LabelLayout,
]);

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
    let chart = null;
    let frame = 0;
    let pending = null;
    let disposed = false;
    const schedule = () => {
      if (disposed || !near || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!near || disposed) return;
        const width = el.clientWidth;
        const height = el.clientHeight;
        if (!width || !height) return;
        if (!chart) {
          chart = init(el, null, { renderer: CHART_TOKENS.renderer, width, height });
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
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    if (observer) observer.observe(el);
    else window.addEventListener('resize', schedule);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      visibility?.disconnect();
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', schedule);
      updateRef.current = null;
      chart?.dispose();
    };
  }, []);

  useEffect(() => {
    updateRef.current?.(option, { reducedMotion: effectiveReducedMotion, dark: isDark });
  }, [option, effectiveReducedMotion, isDark]);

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
      <div
        ref={containerRef}
        className="mt-4 w-full"
        style={{ height }}
        role="img"
        aria-label={title}
      />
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
