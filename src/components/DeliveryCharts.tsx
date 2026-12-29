import { ConsoleFilter } from './ConsoleFilter';
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { Check, ChevronDown } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import EChartCard from '@/design-system/patterns/EChartCard.jsx';
import { CHART_TOKENS } from '@/design-system/tokens/chart.js';
import type { PerfMetricStats, PerfTrend, PerfTrendBucket } from '../lib/perf';

export type TrendMetricKey =
  | 'server.archive_lag_ms'
  | 'server.event_wait_ms'
  | 'server.event_dispatch_ms'
  | 'client.island_ready_ms'
  | 'client.mail_to_island_ms';

export interface CompareItemSpec {
  readonly key: string;
  readonly label: string;
  readonly note?: string;
}

export interface DeliveryChartsProps {
  metrics: Record<string, PerfMetricStats>;
  trend?: PerfTrend;
  stageSpecs: readonly CompareItemSpec[];
  channelSpecs: readonly CompareItemSpec[];
}

interface TrendMetricSpec {
  readonly key: TrendMetricKey;
  readonly label: string;
  readonly shortLabel: string;
}

const TREND_METRICS: readonly TrendMetricSpec[] = [
  { key: 'server.archive_lag_ms', label: '邮件归档延迟（估算）', shortLabel: '归档延迟·估算' },
  { key: 'server.event_wait_ms', label: '事件排队等待（估算）', shortLabel: '排队等待·估算' },
  { key: 'server.event_dispatch_ms', label: '事件处理与发布', shortLabel: '处理与发布' },
  { key: 'client.island_ready_ms', label: 'SSE 至灵动岛就绪', shortLabel: '推送至就绪' },
  { key: 'client.mail_to_island_ms', label: '收件到灵动岛可用（估算）', shortLabel: '收件至就绪·估算' },
];

const SHORT_CHANNEL_LABELS: Readonly<Record<string, string>> = {
  'server.archive_custom_ms': '自建',
  'server.archive_icloud_ms': '直连',
  'server.archive_relay_ms': '转发',
  'server.archive_unknown_ms': '其他',
};

const SHORT_STAGE_LABELS: Readonly<Record<string, string>> = {
  'server.idle_wait_ms': '同步调度',
  'server.sync_request_ms': '同步响应',
  'server.archive_lag_ms': '归档延迟',
  'server.event_wait_ms': '事件排队',
  'server.event_dispatch_ms': '事件发布',
  'server.mail_to_dispatch_ms': '收件→发布',
  'client.island_fetch_ms': '摘要请求',
  'client.island_render_ms': '弹窗渲染',
  'client.island_ready_ms': '推送→就绪',
  'client.mail_to_island_ms': '收件→可用',
};

const CHART_MONO_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Microsoft YaHei UI", monospace';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms === 0) return '0 ms';
  if (ms < 10) return `${Number(ms.toFixed(1))} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) {
    const sec = ms / 1000;
    return `${sec < 10 ? Number(sec.toFixed(2)) : Number(sec.toFixed(1))} s`;
  }
  const totalSec = Math.round(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
  if (hours > 0) return mins > 0 ? `${hours}小时 ${mins}分` : `${hours}小时`;
  return secs > 0 ? `${mins}分 ${secs}秒` : `${mins}分`;
}

function splitDurationParts(ms: number): { num: string; unit: string } {
  if (!Number.isFinite(ms) || ms < 0) return { num: '—', unit: '' };
  if (ms === 0) return { num: '0', unit: 'ms' };
  if (ms < 10) return { num: String(Number(ms.toFixed(1))), unit: 'ms' };
  if (ms < 1000) return { num: String(Math.round(ms)), unit: 'ms' };
  if (ms < 59_950) {
    const sec = ms / 1000;
    return {
      num: String(sec < 10 ? Number(sec.toFixed(2)) : Number(sec.toFixed(1))),
      unit: 's',
    };
  }
  return { num: formatDurationMs(ms), unit: '' };
}

function formatAxisMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) {
    const s = ms / 1000;
    return `${Number.isInteger(s) ? s : Number(s.toFixed(1))}s`;
  }
  if (ms < 3_600_000) {
    const m = ms / 60_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}分`;
  }
  const h = ms / 3_600_000;
  return `${Number.isInteger(h) ? h : Number(h.toFixed(1))}小时`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatClock(unixMs: number, stepS: number, includeDate: boolean): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '';
  const d = new Date(unixMs);
  if (Number.isNaN(d.getTime())) return '';
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (stepS < 60) return `${hhmm}:${pad2(d.getSeconds())}`;
  if (includeDate) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
  return hhmm;
}

function formatPeriodRange(startMs: number, endMs: number, stepS: number, includeDate: boolean): string {
  const start = formatClock(startMs, stepS, includeDate);
  const end = formatClock(endMs, stepS, false);
  return start && end ? `${start}–${end}` : start || '—';
}

function normalizeBucket(raw: PerfTrendBucket | null | undefined): PerfTrendBucket | null {
  if (!raw || !Number.isFinite(raw.count) || raw.count <= 0) return null;
  if (!Number.isFinite(raw.p50) || raw.p50 < 0) return null;
  const p95 = Number.isFinite(raw.p95) && raw.p95 >= 0 ? raw.p95 : raw.p50;
  return { count: Math.round(raw.count), p50: raw.p50, p95 };
}

function getValidMetric(metrics: Record<string, PerfMetricStats>, key: string): PerfMetricStats | null {
  const s = metrics[key];
  return s && Number.isFinite(s.count) && s.count > 0 ? s : null;
}

function withAlpha(rawColor: string, alpha: number, fallbackRgb: [number, number, number]): string {
  const text = rawColor.trim();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hexMatch) {
    const hex = hexMatch[1];
    const r = hex.length === 3 ? parseInt(hex[0] + hex[0], 16) : parseInt(hex.slice(0, 2), 16);
    const g = hex.length === 3 ? parseInt(hex[1] + hex[1], 16) : parseInt(hex.slice(2, 4), 16);
    const b = hex.length === 3 ? parseInt(hex[2] + hex[2], 16) : parseInt(hex.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(text);
  if (rgbMatch) {
    return `rgba(${Math.round(Number(rgbMatch[1]))}, ${Math.round(Number(rgbMatch[2]))}, ${Math.round(Number(rgbMatch[3]))}, ${alpha})`;
  }
  return `rgba(${fallbackRgb[0]}, ${fallbackRgb[1]}, ${fallbackRgb[2]}, ${alpha})`;
}

interface ChartThemePalette {
  readonly isDark: boolean;
  readonly accent: string;
  readonly trendBar: string;
  readonly accentSoftBar: string;
  readonly hoverBand: string;
  readonly axisLabel: string;
  readonly gridline: string;
  readonly surface: string;
}

function readChartPalette(): ChartThemePalette {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return {
      isDark: false,
      accent: '#006f65',
      trendBar: 'rgba(0, 111, 101, 0.50)',
      accentSoftBar: 'rgba(0, 111, 101, 0.34)',
      hoverBand: 'rgba(15, 23, 42, 0.05)',
      axisLabel: CHART_TOKENS.axis.labelColor,
      gridline: CHART_TOKENS.axis.gridlineColor,
      surface: '#ffffff',
    };
  }
  const root = document.documentElement;
  const isDark = root.classList.contains('dark');
  const style = window.getComputedStyle(root);
  const accent = style.getPropertyValue('--op-accent').trim() || (isDark ? '#51e0ca' : '#006f65');
  const surface = style.getPropertyValue('--op-sheet').trim() || (isDark ? '#151e29' : '#ffffff');
  const text3 = style.getPropertyValue('--op-text-3').trim() || (isDark ? '#a1adc1' : '#516580');
  const fallbackRgb: [number, number, number] = isDark ? [81, 224, 202] : [0, 111, 101];
  return {
    isDark,
    accent,
    trendBar: withAlpha(accent, isDark ? 0.56 : 0.48, fallbackRgb),
    accentSoftBar: withAlpha(accent, isDark ? 0.42 : 0.34, fallbackRgb),
    hoverBand: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.045)',
    axisLabel: text3,
    gridline: isDark ? 'rgba(255, 255, 255, 0.09)' : CHART_TOKENS.axis.gridlineColor,
    surface,
  };
}

function useChartThemePalette(): ChartThemePalette {
  const [palette, setPalette] = useState<ChartThemePalette>(readChartPalette);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const sync = () => {
      const next = readChartPalette();
      setPalette(prev => prev.isDark === next.isDark && prev.accent === next.accent &&
        prev.axisLabel === next.axisLabel && prev.surface === next.surface ? prev : next);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-accent'],
    });
    return () => observer.disconnect();
  }, []);

  return palette;
}

/* ==========================================================================
 * Left Card: Slender Rounded-Cap Time-Series Bars (EChartCard)
 * ========================================================================== */

const DeliveryTrendCard = memo(function DeliveryTrendCard({
  trend,
  palette,
  chartHeight,
  tickSplits,
  shortLabel,
}: {
  trend: PerfTrend;
  palette: ChartThemePalette;
  chartHeight: number;
  tickSplits: number;
  shortLabel: boolean;
}) {
  const [userSelected, setUserSelected] = useState<TrendMetricKey | null>(null);
  const [kbdIdx, setKbdIdx] = useState<number | null>(null);

  const seriesMeta = useMemo(() => {
    return TREND_METRICS.map((spec) => {
      const rawArr = trend.series[spec.key];
      const buckets = Array.isArray(rawArr) ? rawArr.map(normalizeBucket) : [];
      const nonNullCount = buckets.reduce((acc, b) => acc + (b ? 1 : 0), 0);
      return { spec, buckets, nonNullCount };
    });
  }, [trend]);

  const activeKey = useMemo<TrendMetricKey>(() => {
    if (userSelected) return userSelected;
    const archive = seriesMeta.find((m) => m.spec.key === 'server.archive_lag_ms');
    if (archive && archive.nonNullCount > 0) return archive.spec.key;
    const first = seriesMeta.find((m) => m.nonNullCount > 0);
    return first ? first.spec.key : 'server.archive_lag_ms';
  }, [userSelected, seriesMeta]);

  const activeSeries = seriesMeta.find((m) => m.spec.key === activeKey) ?? seriesMeta[0];
  const buckets = activeSeries.buckets;
  const totalBuckets = buckets.length;
  const axisBuckets = useMemo(() => {
    if (totalBuckets > 0) return totalBuckets;
    const maxLen = seriesMeta.reduce((acc, m) => Math.max(acc, m.buckets.length), 0);
    return maxLen > 0 ? maxLen : trend.step_s === 1800 ? 48 : 60;
  }, [totalBuckets, seriesMeta, trend.step_s]);

  const stepMs = trend.step_s * 1000;
  const includeDate = axisBuckets * trend.step_s > 7200;

  const { nonNullIndices, latestIdx, xLabels, periodRanges } = useMemo(() => {
    const indices: number[] = [];
    let last = -1;
    const labels: string[] = [];
    const ranges: string[] = [];

    for (let i = 0; i < axisBuckets; i++) {
      const startMs = trend.end_ms - (axisBuckets - i) * stepMs;
      const endMs = startMs + stepMs;
      labels.push(formatClock(endMs, trend.step_s, includeDate && (i === 0 || i === axisBuckets - 1)));
      ranges.push(formatPeriodRange(startMs, endMs, trend.step_s, includeDate));
      const b = i < buckets.length ? buckets[i] : null;
      if (b) {
        indices.push(i);
        last = i;
      }
    }
    return { nonNullIndices: indices, latestIdx: last, xLabels: labels, periodRanges: ranges };
  }, [axisBuckets, buckets, includeDate, stepMs, trend.end_ms, trend.step_s]);

  const safeKbdIdx = kbdIdx !== null && kbdIdx >= 0 && kbdIdx < axisBuckets ? kbdIdx : null;
  const focusIdx = safeKbdIdx ?? (latestIdx >= 0 ? latestIdx : null);
  const focusBucket = focusIdx !== null && focusIdx < buckets.length ? buckets[focusIdx] : null;
  const isKbdActive = safeKbdIdx !== null;

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (axisBuckets <= 0) return;
    if (e.key === 'Escape') {
      setKbdIdx(null);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      setKbdIdx(nonNullIndices.length > 0 ? nonNullIndices[0] : 0);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      setKbdIdx(nonNullIndices.length > 0 ? nonNullIndices[nonNullIndices.length - 1] : axisBuckets - 1);
      return;
    }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    const cur = safeKbdIdx;
    if (nonNullIndices.length > 0) {
      if (cur === null) {
        setKbdIdx(dir > 0 ? nonNullIndices[0] : nonNullIndices[nonNullIndices.length - 1]);
        return;
      }
      const pos = nonNullIndices.indexOf(cur);
      if (pos >= 0) {
        setKbdIdx(nonNullIndices[Math.max(0, Math.min(nonNullIndices.length - 1, pos + dir))]);
        return;
      }
      const next =
        dir > 0
          ? nonNullIndices.find((idx) => idx > cur) ?? nonNullIndices[nonNullIndices.length - 1]
          : [...nonNullIndices].reverse().find((idx) => idx < cur) ?? nonNullIndices[0];
      setKbdIdx(next);
      return;
    }
    setKbdIdx(cur === null ? 0 : Math.max(0, Math.min(axisBuckets - 1, cur + dir)));
  };

  const option = useMemo<Record<string, unknown>>(() => {
    const highlightIdx = safeKbdIdx !== null ? safeKbdIdx : latestIdx;
    const barData: Array<
      | { value: number; itemStyle: { color: string; borderRadius: [number, number, number, number] } }
      | null
    > = new Array(axisBuckets).fill(null);
    const singlePts: Array<{
      value: [number, number];
      symbolSize: number;
      itemStyle: { color: string; borderColor: string; borderWidth: number };
    }> = [];
    const zeroMultiPts: Array<[number, number]> = [];
    let hasPositive = false;

    for (let i = 0; i < axisBuckets; i++) {
      const b = i < buckets.length ? buckets[i] : null;
      if (!b) continue;
      if (b.p50 > 0 || b.p95 > 0) hasPositive = true;
      const isHi = i === highlightIdx;
      if (b.count === 1) {
        singlePts.push({
          value: [i, b.p50],
          symbolSize: isHi ? 8 : 6.5,
          itemStyle: {
            color: palette.surface,
            borderColor: palette.accent,
            borderWidth: isHi ? 2.2 : 1.7,
          },
        });
      } else {
        barData[i] = {
          value: b.p95,
          itemStyle: {
            color: isHi ? palette.accent : palette.trendBar,
            borderRadius: [4, 4, 0, 0],
          },
        };
        if (b.p95 === 0) {
          zeroMultiPts.push([i, 0]);
        }
      }
    }

    const activeMarkLine =
      safeKbdIdx !== null
        ? {
            silent: true,
            symbol: ['none', 'none'],
            animation: false,
            lineStyle: { color: palette.axisLabel, width: 1, type: 'dashed' },
            label: { show: false },
            data: [{ xAxis: safeKbdIdx }],
          }
        : undefined;

    // Responsive sparse ticks across 320, 390, 460-600, 1000-1200, and 1440px.
    const labelStep = Math.max(1, Math.floor((axisBuckets - 1) / tickSplits));

    return {
      grid: { left: 46, right: 12, top: 14, bottom: 26, containLabel: false },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: {
          type: 'shadow',
          shadowStyle: { color: palette.hoverBand },
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [];
          const first = list[0] as
            | { dataIndex?: number; axisValueIndex?: number; value?: unknown }
            | undefined;
          const idx =
            typeof first?.axisValueIndex === 'number'
              ? first.axisValueIndex
              : Array.isArray(first?.value) && typeof first.value[0] === 'number'
                ? first.value[0]
                : typeof first?.dataIndex === 'number'
                  ? first.dataIndex
                  : -1;
          if (idx < 0 || idx >= axisBuckets) return '';
          const b = idx < buckets.length ? buckets[idx] : null;
          const range = escapeHtml(periodRanges[idx] ?? '');
          if (!b) {
            return `<div style="font-family:${CHART_MONO_FONT};font-size:11px;opacity:.75;margin-bottom:2px;">${range}</div><div>暂无样本</div>`;
          }
          if (b.count === 1) {
            return [
              `<div style="font-family:${CHART_MONO_FONT};font-size:11px;opacity:.75;margin-bottom:3px;">${range} · 1 样本</div>`,
              `<div style="font-family:${CHART_MONO_FONT};">单次实测 <strong>${escapeHtml(formatDurationMs(b.p50))}</strong></div>`,
            ].join('');
          }
          return [
            `<div style="font-family:${CHART_MONO_FONT};font-size:11px;opacity:.75;margin-bottom:3px;">${range} · ${b.count} 样本</div>`,
            `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FONT};"><span>P95</span><strong>${escapeHtml(formatDurationMs(b.p95))}</strong></div>`,
            `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FONT};opacity:.85;"><span>P50</span><strong>${escapeHtml(formatDurationMs(b.p50))}</strong></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'category',
        boundaryGap: true,
        data: xLabels,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: palette.axisLabel,
          fontSize: 11,
          fontFamily: CHART_MONO_FONT,
          interval: (index: number) =>
            index === 0 ||
            index === axisBuckets - 1 ||
            (index % labelStep === 0 && axisBuckets - 1 - index >= Math.ceil(labelStep * 0.6)),
          hideOverlap: true,
        },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: hasPositive ? undefined : 10,
        splitNumber: 3,
        axisLabel: {
          color: palette.axisLabel,
          fontSize: 11,
          fontFamily: CHART_MONO_FONT,
          formatter: (v: number) => formatAxisMs(v),
        },
        splitLine: {
          lineStyle: {
            color: palette.gridline,
            type: [3, 4],
            width: 1,
          },
        },
      },
      graphic:
        nonNullIndices.length === 0
          ? [
              {
                type: 'text',
                left: 'center',
                top: '50%',
                style: {
                  text: '当前窗口暂无样本',
                  fill: palette.axisLabel,
                  fontSize: 12,
                },
              },
            ]
          : undefined,
      series: [
        {
          name: 'P95',
          type: 'bar',
          barWidth: '58%',
          barMinWidth: 2,
          barMaxWidth: 8,
          emphasis: {
            itemStyle: { color: palette.accent },
          },
          markLine: activeMarkLine,
          data: barData,
        },
        ...(zeroMultiPts.length > 0
          ? [
              {
                name: '零耗时',
                type: 'scatter',
                silent: true,
                symbol: 'roundRect',
                symbolSize: [5, 2.5],
                itemStyle: { color: palette.accent },
                tooltip: { show: false },
                data: zeroMultiPts,
              },
            ]
          : []),
        ...(singlePts.length > 0
          ? [
              {
                name: '单次实测',
                type: 'scatter',
                symbol: 'circle',
                emphasis: { scale: 1.25 },
                data: singlePts,
              },
            ]
          : []),
      ],
    };
  }, [axisBuckets, buckets, tickSplits, latestIdx, nonNullIndices.length, palette, periodRanges, safeKbdIdx, xLabels]);

  const heroVal = focusBucket
    ? splitDurationParts(focusBucket.count === 1 ? focusBucket.p50 : focusBucket.p95)
    : null;

  const ariaStatus = useMemo(() => {
    if (focusBucket && focusIdx !== null) {
      const range = periodRanges[focusIdx] ?? '';
      return focusBucket.count === 1
        ? `${range} 单次实测 ${formatDurationMs(focusBucket.p50)}`
        : `${range} P95 ${formatDurationMs(focusBucket.p95)}，P50 ${formatDurationMs(focusBucket.p50)}，${focusBucket.count} 样本`;
    }
    return isKbdActive && focusIdx !== null ? `${periodRanges[focusIdx] ?? ''} 暂无样本` : '暂无样本';
  }, [focusBucket, focusIdx, isKbdActive, periodRanges]);

  const selectDisplayLabel =
    shortLabel ? activeSeries.spec.shortLabel : activeSeries.spec.label;

  const headerSlot = (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="dt-select-trigger"
            title={activeSeries.spec.label}
            aria-label={`选择趋势指标，当前：${activeSeries.spec.label}`}
          >
            <span className="dt-select-label">{selectDisplayLabel}</span>
            <ChevronDown
              className="dt-select-icon size-3.5"
              strokeWidth={1.8}
              aria-hidden="true"
            />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="dt-menu-content">
          <DropdownMenuRadioGroup
            value={activeKey}
            onValueChange={(val) => {
              const matched = TREND_METRICS.find((m) => m.key === val);
              if (matched) setUserSelected(matched.key);
              setKbdIdx(null);
            }}
          >
            {seriesMeta.map(({ spec, nonNullCount }) => {
              const checked = spec.key === activeKey;
              return (
                <DropdownMenuRadioItem
                  key={spec.key}
                  value={spec.key}
                  className="dt-menu-item"
                >
                  <span className="dt-menu-item-text">
                    <span>{spec.label}</span>
                    {nonNullCount === 0 ? (
                      <span className="dt-menu-item-empty">无样本</span>
                    ) : null}
                  </span>
                  <Check
                    className={`dt-menu-check size-3.5${checked ? ' is-checked' : ''}`}
                    strokeWidth={2.1}
                    aria-hidden="true"
                  />
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <div className="dt-hero-band">
        {focusBucket && heroVal ? (
          <>
            <span className="dt-hero-val">
              <strong className="dt-hero-num">{heroVal.num}</strong>
              {heroVal.unit ? <span className="dt-hero-unit">{heroVal.unit}</span> : null}
            </span>
            <span className="dt-hero-label">
              {focusBucket.count === 1
                ? isKbdActive
                  ? '选中单次'
                  : '最近单次'
                : isKbdActive
                  ? '选中 P95'
                  : '最近 P95'}
            </span>
            {focusBucket.count > 1 ? (
              <span className="dt-hero-sec">P50 {formatDurationMs(focusBucket.p50)}</span>
            ) : null}
            {isKbdActive && focusIdx !== null ? (
              <span className="dt-hero-kbd">
                {focusBucket.count} 样本 · {periodRanges[focusIdx]}
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className="dt-hero-empty">暂无样本</span>
            {isKbdActive && focusIdx !== null ? (
              <span className="dt-hero-kbd">{periodRanges[focusIdx]}</span>
            ) : null}
          </>
        )}
      </div>
    </>
  );

  return (
    <div
      className="dt-echart-focus"
      tabIndex={0}
      role="region"
      aria-label="收件延迟趋势，聚焦后可按左右方向键、Home 或 End 查值"
      onKeyDown={handleKeyDown}
    >
      <EChartCard
        title="收件延迟趋势"
        option={option}
        height={chartHeight}
        reducedMotion={isKbdActive ? true : undefined}
        headerSlot={headerSlot}
        className="op-card dt-echart-card dt-card-has-band min-w-0 p-4"
      />
      <span className="sr-only" aria-live="polite">
        {ariaStatus}
      </span>
    </div>
  );
});

/* ==========================================================================
 * Right Card: Grouped Vertical Capsule Bar (Channel) & Horizontal Capsule Bar (Stage)
 * ========================================================================== */

const DeliveryCompareCard = memo(function DeliveryCompareCard({
  metrics,
  stageSpecs,
  channelSpecs,
  palette,
  chartHeight,
  compactLabels,
  stageSplits,
  defaultMode = 'channel',
  fixedMode,
  bandNote,
}: {
  metrics: Record<string, PerfMetricStats>;
  stageSpecs: readonly CompareItemSpec[];
  channelSpecs: readonly CompareItemSpec[];
  palette: ChartThemePalette;
  chartHeight: number;
  compactLabels: boolean;
  stageSplits: number;
  defaultMode?: 'channel' | 'stage';
  fixedMode?: 'channel' | 'stage';
  bandNote?: string;
}) {
  const [mode, setMode] = useState<'channel' | 'stage'>(fixedMode ?? defaultMode);
  const currentMode = fixedMode ?? mode;

  const option = useMemo<Record<string, unknown>>(() => {
    const specs = currentMode === 'channel' ? channelSpecs : stageSpecs;
    const rows = specs.map((spec) => ({ spec, stats: getValidMetric(metrics, spec.key) }));
    const hasAny = rows.some((r) => r.stats !== null);
    const hasPositive = rows.some(
      (r) => r.stats !== null && (r.stats.p50 > 0 || (r.stats.count > 1 && r.stats.p95 > 0))
    );

    const p50Data = rows.map(({ stats }) => {
      if (!stats) return null;
      if (stats.count === 1) {
        return { value: stats.p50, itemStyle: { color: palette.accent } };
      }
      return stats.p50;
    });

    const p95Data = rows.map(({ stats }) => {
      if (!stats || stats.count <= 1) return null;
      return stats.p95;
    });

    const tooltipFormatter = (params: unknown) => {
      const list = Array.isArray(params) ? params : [];
      const first = list[0] as { dataIndex?: number } | undefined;
      const idx = typeof first?.dataIndex === 'number' ? first.dataIndex : -1;
      const row = idx >= 0 ? rows[idx] : undefined;
      if (!row) return '';
      const titleHtml = `<div style="font-weight:600;margin-bottom:3px;">${escapeHtml(row.spec.label)}${
        row.spec.note ? `<span style="opacity:.72;font-weight:400;"> · ${escapeHtml(row.spec.note)}</span>` : ''
      }</div>`;
      if (!row.stats) {
        return `${titleHtml}<div>暂无样本</div>`;
      }
      if (row.stats.count === 1) {
        return `${titleHtml}<div style="font-family:${CHART_MONO_FONT};">单次实测 <strong>${escapeHtml(formatDurationMs(row.stats.p50))}</strong></div>`;
      }
      return [
        titleHtml,
        `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FONT};"><span>P50</span><strong>${escapeHtml(formatDurationMs(row.stats.p50))}</strong></div>`,
        `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FONT};"><span>P95</span><strong>${escapeHtml(formatDurationMs(row.stats.p95))}</strong></div>`,
        `<div style="display:flex;justify-content:space-between;gap:14px;font-family:${CHART_MONO_FONT};opacity:.8;"><span>样本</span><span>${row.stats.count.toLocaleString('en-US')} 次</span></div>`,
      ].join('');
    };

    const emptyGraphic = !hasAny
      ? [
          {
            type: 'text',
            left: 'center',
            top: '50%',
            style: {
              text: currentMode === 'channel' ? '当前窗口暂无渠道样本' : '当前窗口暂无阶段样本',
              fill: palette.axisLabel,
              fontSize: 12,
            },
          },
        ]
      : undefined;

    if (currentMode === 'channel') {
      const xCategories = rows.map(({ spec }) =>
        compactLabels ? SHORT_CHANNEL_LABELS[spec.key] ?? spec.label : spec.label
      );

      return {
        grid: { left: 46, right: 12, top: 14, bottom: 26, containLabel: false },
        tooltip: {
          trigger: 'axis',
          confine: true,
          axisPointer: { type: 'shadow', shadowStyle: { color: palette.hoverBand } },
          formatter: tooltipFormatter,
        },
        xAxis: {
          type: 'category',
          data: xCategories,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: palette.axisLabel,
            fontSize: 11,
            interval: 0,
          },
        },
        yAxis: {
          type: 'value',
          min: 0,
          max: hasPositive ? undefined : 10,
          splitNumber: 3,
          axisLabel: {
            color: palette.axisLabel,
            fontSize: 11,
            fontFamily: CHART_MONO_FONT,
            formatter: (v: number) => formatAxisMs(v),
          },
          splitLine: {
            lineStyle: {
              color: palette.gridline,
              type: [3, 4],
              width: 1,
            },
          },
        },
        graphic: emptyGraphic,
        series: [
          {
            name: 'P50',
            type: 'bar',
            barWidth: 10,
            barGap: '28%',
            itemStyle: {
              color: palette.accentSoftBar,
              borderRadius: [5, 5, 0, 0],
            },
            data: p50Data,
          },
          {
            name: 'P95',
            type: 'bar',
            barWidth: 10,
            itemStyle: {
              color: palette.accent,
              borderRadius: [5, 5, 0, 0],
            },
            data: p95Data,
          },
        ],
      };
    }

    // Stage mode: compact 10-item horizontal capsule bars with concise unambiguous labels.
    return {
      grid: { left: 6, right: 14, top: 10, bottom: 26, containLabel: true },
      tooltip: {
        trigger: 'axis',
        confine: true,
        axisPointer: { type: 'shadow', shadowStyle: { color: palette.hoverBand } },
        formatter: tooltipFormatter,
      },
      xAxis: {
        type: 'value',
        min: 0,
        max: hasPositive ? undefined : 10,
        splitNumber: stageSplits,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: palette.axisLabel,
          fontSize: 11,
          fontFamily: CHART_MONO_FONT,
          formatter: (v: number) => formatAxisMs(v),
          hideOverlap: true,
        },
        splitLine: {
          lineStyle: {
            color: palette.gridline,
            type: [3, 4],
            width: 1,
          },
        },
      },
      yAxis: {
        type: 'category',
        inverse: true,
        data: rows.map((r) => SHORT_STAGE_LABELS[r.spec.key] ?? r.spec.label),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: palette.axisLabel,
          fontSize: 11,
          interval: 0,
        },
      },
      graphic: emptyGraphic,
      series: [
        {
          name: 'P50',
          type: 'bar',
          barWidth: 5,
          barGap: '24%',
          itemStyle: {
            color: palette.accentSoftBar,
            borderRadius: [0, 5, 5, 0],
          },
          data: p50Data,
        },
        {
          name: 'P95',
          type: 'bar',
          barWidth: 5,
          itemStyle: {
            color: palette.accent,
            borderRadius: [0, 5, 5, 0],
          },
          data: p95Data,
        },
      ],
    };
  }, [stageSplits, channelSpecs, compactLabels, currentMode, metrics, palette, stageSpecs]);

  const title = currentMode === 'channel' ? '分渠道归档对比' : '分阶段耗时对比';
  const note =
    bandNote ?? (currentMode === 'channel' ? '按主号配置（估算）' : '各阶段独立，不可相加');

  const headerSlot = (
    <>
      {!fixedMode ? (
        <ConsoleFilter<'channel' | 'stage'> label="切换对比维度" className="shrink-0 justify-self-end"
          value={currentMode} onChange={setMode}
          options={[{ value: 'channel', label: '分渠道' }, { value: 'stage', label: '分阶段' }]} />
      ) : (
        <span className="dt-band-spacer" aria-hidden="true" />
      )}

      <div className="dt-hero-band dt-compare-band">
        <span className="dt-bar-legend" aria-hidden="true">
          <span>
            <i className="dt-swatch is-soft" />
            P50
          </span>
          <span>
            <i className="dt-swatch is-solid" />
            P95
          </span>
        </span>
        <span className="dt-compare-note">{note}</span>
      </div>
    </>
  );

  return (
    <EChartCard
      title={title}
      option={option}
      height={chartHeight}
      headerSlot={headerSlot}
      className="op-card dt-echart-card dt-card-has-band min-w-0 p-4"
    />
  );
});

function DeliveryCharts({
  metrics,
  trend,
  stageSpecs,
  channelSpecs,
}: DeliveryChartsProps) {
  const palette = useChartThemePalette();
  const deckRef = useRef<HTMLDivElement | null>(null);
  const [deckWidth, setDeckWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1024
  );

  useEffect(() => {
    const el = deckRef.current;
    if (!el) return undefined;
    // Pass only breakpoint-dependent values to the memoized chart cards.
    // EChartCard handles continuous pixel resizes without resetting the options.
    const update = () => {
      const width = el.clientWidth;
      if (width) setDeckWidth(width);
    };
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isSideBySide = deckWidth >= 820;
  const leftCardWidth = isSideBySide ? Math.round((deckWidth - 14) * (1.38 / 2.38)) : deckWidth;
  const rightCardWidth = isSideBySide ? Math.round((deckWidth - 14) * (1 / 2.38)) : deckWidth;
  const chartHeight = deckWidth < 440 ? 218 : 244;
  const hasTrendObj = Boolean(trend && Number.isFinite(trend.step_s) && trend.step_s > 0);

  return (
    <div ref={deckRef} className="dt-charts-deck">
      {hasTrendObj && trend ? (
        <>
          <DeliveryTrendCard
            trend={trend}
            palette={palette}
            chartHeight={chartHeight}
            tickSplits={leftCardWidth < 360 ? 2 : leftCardWidth < 540 ? 3 : 4}
            shortLabel={leftCardWidth < 420}
          />
          <DeliveryCompareCard
            metrics={metrics}
            stageSpecs={stageSpecs}
            channelSpecs={channelSpecs}
            palette={palette}
            chartHeight={chartHeight}
            compactLabels={rightCardWidth < 400}
            stageSplits={rightCardWidth < 340 ? 2 : 3}
            defaultMode="channel"
          />
        </>
      ) : (
        <>
          <DeliveryCompareCard
            metrics={metrics}
            stageSpecs={stageSpecs}
            channelSpecs={channelSpecs}
            palette={palette}
            chartHeight={chartHeight}
            compactLabels={leftCardWidth < 400}
            stageSplits={leftCardWidth < 340 ? 2 : 3}
            fixedMode="channel"
            bandNote="未返回时序 · 按主号配置（估算）"
          />
          <DeliveryCompareCard
            metrics={metrics}
            stageSpecs={stageSpecs}
            channelSpecs={channelSpecs}
            palette={palette}
            chartHeight={chartHeight}
            compactLabels={rightCardWidth < 400}
            stageSplits={rightCardWidth < 340 ? 2 : 3}
            fixedMode="stage"
          />
        </>
      )}
    </div>
  );
}

export default memo(DeliveryCharts);
