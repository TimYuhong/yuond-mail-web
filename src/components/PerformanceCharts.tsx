import { useEffect, useMemo, useState } from 'react';
import EChartCard from '@/design-system/patterns/EChartCard.jsx';
import { AnimatedCircularProgressBar } from '@/components/ui/animated-circular-progress-bar';
import { CHART_TOKENS } from '@/design-system/tokens/chart.js';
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

const RATIO_COLOR_MAP: Record<PerformanceRatioItem['tone'], string> = {
  teal: 'var(--ds-accent-teal)',
  blue: 'var(--ds-chart-ring-blue)',
  gold: 'var(--ds-accent-gold)',
};

export default function PerformanceCharts({
  metrics,
  ratios,
  totalSamples,
  activeWindowLabel,
}: PerformanceChartsProps) {
  const isDark = useIsDark();

  const activeMetrics = useMemo(
    () => metrics.filter((m) => m.stats.count > 0),
    [metrics]
  );

  const latencyRows = useMemo(
    () =>
      [...activeMetrics]
        .sort((a, b) => b.stats.p95 - a.stats.p95 || b.stats.p99 - a.stats.p99)
        .slice(0, 10),
    [activeMetrics]
  );

  const latencyHeight = Math.max(250, Math.min(440, latencyRows.length * 36 + 64));

  const latencyOption = useMemo<Record<string, unknown>>(() => {
    const categories = latencyRows.map((m) => m.label);
    const p50 = latencyRows.map((m) => roundMs(m.stats.p50));
    const p95 = latencyRows.map((m) => roundMs(m.stats.p95));
    const p99 = latencyRows.map((m) => roundMs(m.stats.p99));

    return {
      textStyle: {
        fontFamily: CHART_FONT_FAMILY,
      },
      legend: {
        top: 0,
        right: 0,
        itemWidth: 10,
        itemHeight: 10,
        itemGap: 14,
        textStyle: {
          fontSize: 11,
          color: isDark ? '#a1a1aa' : '#68686f',
        },
        data: ['P50', 'P95', 'P99'],
      },
      grid: {
        left: 16,
        right: 24,
        top: 32,
        bottom: 12,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        textStyle: {
          fontFamily: CHART_FONT_FAMILY,
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as { dataIndex?: number } | undefined;
          const row = typeof first?.dataIndex === 'number' ? latencyRows[first.dataIndex] : undefined;
          if (!row) return '';
          return [
            `<div style="font-weight:600;margin-bottom:4px;">${escapeHtml(row.label)} <span style="opacity:.7;font-weight:400;">(${row.stats.count} 样本)</span></div>`,
            `<div>P50：<strong>${formatMs(row.stats.p50)}</strong></div>`,
            `<div>P95：<strong>${formatMs(row.stats.p95)}</strong></div>`,
            `<div>P99：<strong>${formatMs(row.stats.p99)}</strong></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'value',
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: '#68686f',
          fontSize: 11,
          formatter: (val: number) => (val === 0 ? '0' : `${val}ms`),
        },
        splitLine: {
          lineStyle: {
            color: CHART_TOKENS.axis.gridlineColor,
            type: CHART_TOKENS.axis.gridlineDash,
            width: CHART_TOKENS.axis.gridlineWidth,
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
          color: '#68686f',
          fontSize: 11,
          width: 124,
          padding: [0, 4, 0, 2],
          overflow: 'truncate',
        },
      },
      series: [
        {
          name: 'P50',
          type: 'bar',
          data: p50,
          barMaxWidth: 8,
          barGap: '20%',
          itemStyle: { color: '#3baea0', borderRadius: [0, 4, 4, 0] },
        },
        {
          name: 'P95',
          type: 'bar',
          data: p95,
          barMaxWidth: 8,
          itemStyle: { color: '#f5a623', borderRadius: [0, 4, 4, 0] },
        },
        {
          name: 'P99',
          type: 'bar',
          data: p99,
          barMaxWidth: 8,
          itemStyle: { color: '#f26b3a', borderRadius: [0, 4, 4, 0] },
        },
      ],
    };
  }, [latencyRows, isDark]);

  const sampleData = useMemo(() => {
    const sorted = [...activeMetrics].sort((a, b) => b.stats.count - a.stats.count);
    const top = sorted.slice(0, 5).map((m) => ({ name: m.label, value: m.stats.count }));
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
    return {
      textStyle: {
        fontFamily: CHART_FONT_FAMILY,
      },
      title: {
        text: totalSamples.toLocaleString('en-US'),
        subtext: '总样本',
        left: 'center',
        top: '33%',
        itemGap: 2,
        textStyle: {
          fontSize: 22,
          fontWeight: 600,
          color: isDark ? '#fafafa' : '#18181b',
        },
        subtextStyle: {
          fontSize: 11,
          color: isDark ? '#a1a1aa' : '#68686f',
        },
      },
      tooltip: {
        trigger: 'item',
        textStyle: {
          fontFamily: CHART_FONT_FAMILY,
        },
        formatter: (params: unknown) => {
          const p = params as { name?: string; value?: number; percent?: number };
          return `<div style="font-weight:600;margin-bottom:2px;">${escapeHtml(String(p.name || ''))}</div><div>${Number(p.value || 0).toLocaleString('en-US')} 样本（${p.percent ?? 0}%）</div>`;
        },
      },
      legend: {
        type: 'plain',
        orient: 'horizontal',
        bottom: 4,
        left: 'center',
        width: '92%',
        itemWidth: 10,
        itemHeight: 10,
        itemGap: 12,
        icon: 'circle',
        textStyle: {
          fontSize: 11,
          color: isDark ? '#a1a1aa' : '#68686f',
        },
      },
      series: [
        {
          name: '样本分布',
          type: 'pie',
          radius: ['46%', '68%'],
          center: ['50%', '39%'],
          padAngle: 1.5,
          avoidLabelOverlap: true,
          label: { show: false },
          labelLine: { show: false },
          itemStyle: {
            borderColor: '#ffffff',
            borderWidth: 2,
            borderRadius: 4,
          },
          data: sampleData,
        },
      ],
    };
  }, [sampleData, totalSamples, isDark]);

  if (activeMetrics.length === 0 && ratios.length === 0) return null;

  return (
    <div className="flex flex-col gap-3">
      {ratios.length > 0 ? (
        <div className="console-perf-ratios-grid">
          {ratios.map((item) => (
            <div
              key={item.id}
              className="flex items-center gap-3 rounded-[var(--ds-radius-inner)] border px-3.5 py-2.5"
              style={{
                backgroundColor: 'var(--ds-surface-soft)',
                borderColor: 'var(--ds-border-default)',
              }}
            >
              <AnimatedCircularProgressBar
                max={100}
                min={0}
                value={Math.max(0, Math.min(100, Math.round(item.percent)))}
                strokeWidth={9}
                gapPercent={4}
                gaugePrimaryColor={RATIO_COLOR_MAP[item.tone]}
                gaugeSecondaryColor="var(--ds-border-default)"
                className="size-12 shrink-0 text-xs font-semibold tabular-nums"
              />
              <div className="min-w-0">
                <p
                  className="truncate text-xs font-semibold leading-snug"
                  style={{ color: 'var(--ds-text-primary)' }}
                >
                  {item.label}
                </p>
                <p
                  className="mt-0.5 truncate text-[length:var(--ds-font-xs)] tabular-nums"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  {item.detail}（{Math.round(item.percent)}%）
                </p>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {activeMetrics.length > 0 ? (
        <div className="console-perf-charts-grid">
          <EChartCard
            title="延迟分位数对比"
            subtitle={
              activeMetrics.length > latencyRows.length
                ? `按 P95 降序 · 展示前 ${latencyRows.length} 项（共 ${activeMetrics.length} 项）`
                : `按 P95 降序 · 窗口 ${activeWindowLabel}`
            }
            option={latencyOption}
            height={latencyHeight}
            footerNote="单位：毫秒 (ms) · 悬停查看精确样本数与分位数"
            className="min-w-0 p-4 shadow-none sm:p-5"
          />

          <EChartCard
            title="样本分布"
            subtitle={`窗口 ${activeWindowLabel} 内各指标占比`}
            option={distributionOption}
            height={latencyHeight}
            footerNote="低样本指标易受单次抖动影响，建议结合时间窗口判断"
            className="min-w-0 p-4 shadow-none sm:p-5"
          />
        </div>
      ) : null}
    </div>
  );
}
