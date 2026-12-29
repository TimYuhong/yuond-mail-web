import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { memo, useEffect, useMemo, useState } from 'react';
import EChartCard from '@/design-system/patterns/EChartCard.jsx';
import { AnimatedCircularProgressBar } from '@/components/ui/animated-circular-progress-bar';
import type { PerfMetricStats } from '../lib/perf';

export interface PerformanceChartMetric {
  key: string;
  label: string;
  stats: PerfMetricStats;
}

export interface PerformanceRatioItem {
  id: string;
  label: string;
  detail: string;
  percent: number;
  tone: 'teal' | 'blue' | 'gold';
}

interface PerformanceChartsProps {
  metrics: PerformanceChartMetric[];
  ratios: PerformanceRatioItem[];
  totalSamples: number;
  activeWindowLabel: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms === 0) return '0 ms';
  if (ms < 10) return `${Number(ms.toFixed(1))} ms`;
  return `${Math.round(ms).toLocaleString('en-US')} ms`;
}

function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return ms < 10 ? Number(ms.toFixed(1)) : Math.round(ms);
}

function useIsDark(): boolean {
  const [isDark, setIsDark] = useState(() =>
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false
  );

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const sync = () => setIsDark(document.documentElement.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  return isDark;
}

const CHART_FONT_FAMILY =
  'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif';

const CHART_MONO_FAMILY =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Microsoft YaHei UI", monospace';

// Obsidian & Porcelain unified neutral ramp + single teal semantic accent
const RATIO_COLOR_MAP: Record<PerformanceRatioItem['tone'], string> = {
  teal: 'var(--op-accent)',
  blue: 'var(--op-text-1)',
  gold: 'var(--op-text-2)',
};

const LIGHT_DONUT_PALETTE = [
  '#0f766e',
  '#111318',
  '#4b5262',
  '#788091',
  '#9aa2b2',
  '#c8ceda',
];

const DARK_DONUT_PALETTE = [
  '#2dd4bf',
  '#e2e8f0',
  '#94a3b8',
  '#64748b',
  '#475569',
  '#334155',
];

function PerformanceCharts({
  metrics,
  ratios,
  totalSamples,
  activeWindowLabel,
}: PerformanceChartsProps) {
  const isDark = useIsDark();
  const reduced = usePrefersReducedMotion();

  const activeMetrics = useMemo(
    () => metrics.filter((m) => m.stats.count > 0),
    [metrics]
  );

  const multiSampleMetrics = useMemo(
    () => activeMetrics.filter((m) => m.stats.count > 1),
    [activeMetrics]
  );

  const latencyRows = useMemo(
    () =>
      [...multiSampleMetrics]
        .sort((a, b) => b.stats.p95 - a.stats.p95 || b.stats.p99 - a.stats.p99)
        .slice(0, 10),
    [multiSampleMetrics]
  );

  const latencyHeight = Math.max(250, Math.min(440, latencyRows.length * 36 + 64));

  const latencyOption = useMemo<Record<string, unknown>>(() => {
    const categories = latencyRows.map((m) => m.label);
    const p50 = latencyRows.map((m) => roundMs(m.stats.p50));
    const p95 = latencyRows.map((m) => roundMs(m.stats.p95));
    const p99 = latencyRows.map((m) => roundMs(m.stats.p99));

    const axisLabelColor = isDark ? '#a1a8b8' : '#646b7a';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(17, 19, 24, 0.07)';
    const legendColor = isDark ? '#a1a8b8' : '#4b5262';
    const p50Color = isDark ? '#2dd4bf' : '#0f766e';
    const p95Color = isDark ? '#94a3b8' : '#525a6c';
    const p99Color = isDark ? '#f1f5f9' : '#111318';

    return {
      color: [p50Color, p95Color, p99Color],
      textStyle: {
        fontFamily: CHART_FONT_FAMILY,
      },
      legend: {
        top: 0,
        right: 0,
        itemWidth: 9,
        itemHeight: 9,
        itemGap: 14,
        icon: 'roundRect',
        textStyle: {
          fontSize: 11,
          fontFamily: CHART_MONO_FAMILY,
          color: legendColor,
        },
        data: ['P50', 'P95', 'P99'],
      },
      grid: {
        left: 14,
        right: 22,
        top: 32,
        bottom: 10,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: {
            color: isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(17, 19, 24, 0.035)',
          },
        },
        backgroundColor: isDark ? '#1c202a' : '#111318',
        borderColor: 'rgba(255, 255, 255, 0.12)',
        borderWidth: 1,
        textStyle: {
          color: '#f8fafc',
          fontSize: 12,
          fontFamily: CHART_FONT_FAMILY,
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { dataIndex?: number } | undefined;
          const row =
            typeof first?.dataIndex === 'number' ? latencyRows[first.dataIndex] : undefined;
          if (!row) return '';
          return [
            `<div style="font-weight:600;margin-bottom:5px;color:#f8fafc;">${escapeHtml(row.label)} <span style="opacity:.62;font-weight:400;font-family:${CHART_MONO_FAMILY};">(${row.stats.count})</span></div>`,
            `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FAMILY};"><span style="color:#2dd4bf;">P50</span><strong>${formatMs(row.stats.p50)}</strong></div>`,
            `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FAMILY};"><span style="color:#cbd5e1;">P95</span><strong>${formatMs(row.stats.p95)}</strong></div>`,
            `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FAMILY};"><span style="color:#f8fafc;">P99</span><strong>${formatMs(row.stats.p99)}</strong></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'value',
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: axisLabelColor,
          fontSize: 11,
          fontFamily: CHART_MONO_FAMILY,
          formatter: (val: number) => (val === 0 ? '0' : `${val}ms`),
        },
        splitLine: {
          lineStyle: {
            color: gridColor,
            type: [3, 4],
            width: 1,
          },
        },
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: categories,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: axisLabelColor,
          fontSize: 11.5,
          fontFamily: CHART_FONT_FAMILY,
          width: 128,
          padding: [0, 6, 0, 2],
          overflow: 'truncate',
        },
      },
      series: [
        {
          name: 'P50',
          type: 'bar',
          data: p50,
          barMaxWidth: 7,
          barGap: '24%',
          itemStyle: { color: p50Color, borderRadius: [0, 3, 3, 0] },
        },
        {
          name: 'P95',
          type: 'bar',
          data: p95,
          barMaxWidth: 7,
          itemStyle: { color: p95Color, borderRadius: [0, 3, 3, 0] },
        },
        {
          name: 'P99',
          type: 'bar',
          data: p99,
          barMaxWidth: 7,
          itemStyle: { color: p99Color, borderRadius: [0, 3, 3, 0] },
        },
      ],
    };
  }, [latencyRows, isDark]);

  const sampleData = useMemo(() => {
    const sorted = [...activeMetrics].sort((a, b) => b.stats.count - a.stats.count);
    const top = sorted.slice(0, 5).map((m) => ({
      name: m.stats.count === 1 ? `${m.label}（仅 1 次）` : m.label,
      value: m.stats.count,
    }));
    const rest = sorted.slice(5);
    if (rest.length > 0) {
      const restSum = rest.reduce((sum, m) => sum + m.stats.count, 0);
      if (restSum > 0) {
        top.push({ name: `其他（${rest.length} 项）`, value: restSum });
      }
    }
    return top;
  }, [activeMetrics]);

  const distributionOption = useMemo<Record<string, unknown>>(() => {
    const sliceBorder = isDark ? '#111318' : '#ffffff';
    const titleColor = isDark ? '#f8fafc' : '#0f1115';
    const subtextColor = isDark ? '#a1a8b8' : '#646b7a';
    const legendColor = isDark ? '#a1a8b8' : '#4b5262';

    return {
      color: isDark ? DARK_DONUT_PALETTE : LIGHT_DONUT_PALETTE,
      textStyle: {
        fontFamily: CHART_FONT_FAMILY,
      },
      title: {
        text: totalSamples.toLocaleString('en-US'),
        subtext: '全部指标样本',
        left: 'center',
        top: '32%',
        itemGap: 3,
        textStyle: {
          fontSize: 22,
          fontWeight: 600,
          fontFamily: CHART_MONO_FAMILY,
          color: titleColor,
        },
        subtextStyle: {
          fontSize: 11,
          fontFamily: CHART_FONT_FAMILY,
          color: subtextColor,
        },
      },
      tooltip: {
        trigger: 'item',
        backgroundColor: isDark ? '#1c202a' : '#111318',
        borderColor: 'rgba(255, 255, 255, 0.12)',
        borderWidth: 1,
        textStyle: {
          color: '#f8fafc',
          fontSize: 12,
          fontFamily: CHART_FONT_FAMILY,
        },
        formatter: (params: unknown) => {
          const p = params as { name?: string; value?: number; percent?: number };
          return [
            `<div style="font-weight:600;margin-bottom:3px;color:#f8fafc;">${escapeHtml(String(p.name || ''))}</div>`,
            `<div style="font-family:${CHART_MONO_FAMILY};color:#e2e8f0;">${Number(p.value || 0).toLocaleString('en-US')} 样本（${p.percent ?? 0}%）</div>`,
          ].join('');
        },
      },
      legend: {
        type: 'plain',
        orient: 'horizontal',
        bottom: 4,
        left: 'center',
        width: '92%',
        itemWidth: 8,
        itemHeight: 8,
        itemGap: 12,
        icon: 'circle',
        textStyle: {
          fontSize: 11,
          fontFamily: CHART_FONT_FAMILY,
          color: legendColor,
        },
      },
      series: [
        {
          name: '样本分布',
          type: 'pie',
          emphasis: { focus: 'self', scale: !reduced, scaleSize: 4 },
          blur: { itemStyle: { opacity: 0.5 } },
          radius: ['48%', '68%'],
          center: ['50%', '39%'],
          padAngle: 1.5,
          avoidLabelOverlap: true,
          label: { show: false },
          labelLine: { show: false },
          itemStyle: {
            borderColor: sliceBorder,
            borderWidth: 2,
            borderRadius: 4,
          },
          data: sampleData,
        },
      ],
    };
  }, [sampleData, totalSamples, isDark, reduced]);

  if (activeMetrics.length === 0 && ratios.length === 0) return null;

  return (
    <div className="flex flex-col gap-3.5">
      {ratios.length > 0 ? (
        <div className="console-perf-ratios-grid">
          {ratios.map((item) => {
            const pct = Math.max(0, Math.min(100, Math.round(item.percent)));
            return (
              <div
                key={item.id}
                className="op-card-recessed console-lift flex items-center gap-3 px-3.5 py-2.5"
              >
                <AnimatedCircularProgressBar
                  max={100}
                  min={0}
                  value={pct}
                  strokeWidth={8}
                  gapPercent={4}
                  gaugePrimaryColor={RATIO_COLOR_MAP[item.tone]}
                  gaugeSecondaryColor="var(--op-border-strong)"
                  className="console-mono size-12 shrink-0 text-[12px] font-semibold text-[var(--op-text-1)]"
                />
                <div className="min-w-0">
                  <p
                    className="truncate text-[12.5px] leading-snug font-semibold"
                    style={{ color: 'var(--op-text-1)' }}
                  >
                    {item.label}
                  </p>
                  <p
                    className="console-mono mt-0.5 truncate text-[11.5px]"
                    style={{ color: 'var(--op-text-3)' }}
                  >
                    {item.detail}（{pct}%）
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {activeMetrics.length > 0 ? (
        <div className="console-perf-charts-grid">
          {latencyRows.length > 0 ? (
            <EChartCard
              title="延迟分位数对比"
              subtitle={
                multiSampleMetrics.length > latencyRows.length
                  ? `按 P95 降序 · 展示前 ${latencyRows.length} 项（共 ${multiSampleMetrics.length} 项多次采样指标）`
                  : `按 P95 降序 · 窗口 ${activeWindowLabel}`
              }
              option={latencyOption}
              height={latencyHeight}
              footerNote="单位：毫秒 (ms) · 悬停查看精确样本数与分位数 · 单次采样不参与分位数对比"
              className="op-card min-w-0 p-4 sm:p-5"
            />
          ) : (
            <div className="op-card flex min-w-0 flex-col items-center justify-center gap-1.5 p-4 text-center sm:p-5">
              <p className="text-[13px] font-semibold" style={{ color: 'var(--op-text-1)' }}>
                延迟分位数对比
              </p>
              <p className="text-[12px] leading-relaxed" style={{ color: 'var(--op-text-3)' }}>
                当前窗口内各指标均只有 1 次采样，至少 2 次采样后才展示分位数对比。
              </p>
            </div>
          )}

          <EChartCard
            title="样本分布"
            subtitle={`窗口 ${activeWindowLabel} 内全部指标样本占比`}
            option={distributionOption}
            height={latencyHeight}
            footerNote="单次采样在图中标注为“仅 1 次”，低样本指标易受单次抖动影响"
            className="op-card min-w-0 p-4 sm:p-5"
          />
        </div>
      ) : null}
    </div>
  );
}

export default memo(PerformanceCharts);
