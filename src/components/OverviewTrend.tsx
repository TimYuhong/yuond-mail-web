import { ChartColumn, ChartLine } from 'lucide';
import MorphIcon from '@/components/MorphIcon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { pauseOffscreen } from '@/lib/visibleMotion';
import { memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { ArrivalTrend } from '../lib/types';
import { Button } from '@/components/ui/button';
import { ConsoleFilter } from './ConsoleFilter';
import './overview-trend.css';

type RangeKey = 'hourly' | 'daily';

type TrendSlot = {
  short: string;
  full: string;
  partial: boolean;
};

type TrendSlots = {
  hourly: TrendSlot[];
  daily: TrendSlot[];
  cutoff: string;
};

const HOUR = 3600;
const DAY = 86400;
const BEIJING_OFFSET = 8 * HOUR;
const MS_PER_DAY = DAY * 1000;
const HOURLY_TICK_INDEXES = new Set([0, 6, 12, 18, 23]);
const EMPTY_HOURLY = Array<number>(24).fill(0);
const EMPTY_DAILY = Array<number>(7).fill(0);

const countFormat = new Intl.NumberFormat('zh-CN');

function pad2(value: number) {
  return String(value).padStart(2, '0');
}

function dayParts(dayIndex: number) {
  const date = new Date(dayIndex * MS_PER_DAY);
  return { month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function buildSlots(asOfSeconds: number): TrendSlots {
  const localSeconds = Math.floor(asOfSeconds) + BEIJING_OFFSET;
  const hourIndex = Math.floor(localSeconds / HOUR);
  const dayIndex = Math.floor(localSeconds / DAY);
  const hour = ((hourIndex % 24) + 24) % 24;
  const minute = Math.floor((((localSeconds % HOUR) + HOUR) % HOUR) / 60);

  const hourly: TrendSlot[] = [];
  for (let i = 0; i < 24; i += 1) {
    const slotHourIndex = hourIndex - (23 - i);
    const slotDayIndex = Math.floor(slotHourIndex / 24);
    const h = ((slotHourIndex % 24) + 24) % 24;
    const hh = `${pad2(h)}:00`;
    const date = slotDayIndex === dayIndex ? '今天' : '昨天';
    hourly.push({ short: hh, full: `${date} ${hh}`, partial: i === 23 });
  }

  const daily: TrendSlot[] = [];
  for (let i = 0; i < 7; i += 1) {
    const currentDay = dayIndex - (6 - i);
    const { month, day } = dayParts(currentDay);
    const diff = dayIndex - currentDay;
    const prefix = diff === 0 ? '今天' : diff === 1 ? '昨天' : '';
    daily.push({
      short: `${month}/${day}`,
      full: `${prefix ? `${prefix} ` : ''}${month}月${day}日`,
      partial: i === 6,
    });
  }

  return {
    hourly,
    daily,
    cutoff: `${pad2(hour)}:${pad2(minute)}`,
  };
}

function niceTop(maxValue: number) {
  if (!(maxValue > 0)) return 4;
  const rough = maxValue / 4;
  if (rough <= 1) return 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const normalized = rough / power;
  const multiplier = [1, 2, 2.5, 3, 4, 5, 6, 8, 10].find((m) => m >= normalized) ?? 10;
  let step = multiplier * power;
  if (!Number.isInteger(step)) step = Math.ceil(step);
  return step * 4;
}

function formatCount(value: number) {
  return countFormat.format(Math.round(value));
}

type Props = {
  data: ArrivalTrend | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
};

export const OverviewTrend = memo(function OverviewTrend({ data, loading, error, onRetry }: Props) {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  const pending = !data && !error;
  useEffect(() => {
    if (pending && panel.current) return pauseOffscreen(panel.current);
  }, [pending]);
  const [line, setLine] = useState(true);
  const gradientId = useId();
  const barsRef = useRef<HTMLDivElement>(null);
  const scrub = useRef<{ id: number; x: number; y: number; left: number; width: number; index: number } | null>(null);
  const [range, setRange] = useState<RangeKey>('hourly');
  const [picked, setPicked] = useState<Record<RangeKey, number | null>>({
    hourly: null,
    daily: null,
  });

  const slots = useMemo(() => buildSlots(data?.as_of ?? 0), [data?.as_of]);
  const values = data ? (range === 'hourly' ? data.hourly : data.daily) : range === 'hourly' ? EMPTY_HOURLY : EMPTY_DAILY;
  const activeSlots = range === 'hourly' ? slots.hourly : slots.daily;
  const rangeLabel = range === 'hourly' ? '24 小时' : '7 天';
  const partialLabel = range === 'hourly' ? '当前小时未结束' : '今日未结束';

  const total = useMemo(() => values.reduce((sum, value) => sum + value, 0), [values]);
  const peakIndex = useMemo(() => {
    let best = 0;
    for (let i = 1; i < values.length; i += 1) {
      if (values[i] > values[best]) best = i;
    }
    return best;
  }, [values]);
  const peakValue = values[peakIndex] ?? 0;
  const defaultIndex = peakValue > 0 ? peakIndex : values.length - 1;
  const selectedIndex = Math.min(picked[range] ?? defaultIndex, values.length - 1);
  const selectedValue = values[selectedIndex] ?? 0;
  const selectedSlot = activeSlots[selectedIndex];

  const topValue = niceTop(Math.max(...values, 0));
  const points = useMemo(() => values.map((value, i) =>
    `${(i + 0.5) * 100 / values.length},${100 - value * 100 / (topValue || 1)}`
  ).join(' '), [values, topValue]);
  const axisTicks = [topValue, topValue * 0.75, topValue * 0.5, topValue * 0.25, 0];
  const note =
    total === 0
      ? `${rangeLabel}暂无收件记录，最后时段尚未结束。`
      : `${rangeLabel}共收到 ${formatCount(total)} 封，高峰在${activeSlots[peakIndex]?.full ?? ''}，共 ${formatCount(
          peakValue
        )} 封。最后时段尚未结束。`;

  const selectValue = (index: number) => {
    setPicked((prev) => (prev[range] === index ? prev : { ...prev, [range]: index }));
  };

  const onBarKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = index - 1;
    else if (event.key === 'ArrowRight') next = index + 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = values.length - 1;
    if (next === null) return;
    event.preventDefault();
    const clamped = Math.max(0, Math.min(values.length - 1, next));
    selectValue(clamped);
    barsRef.current?.querySelectorAll<HTMLButtonElement>('.ov-trend-bar')[clamped]?.focus();
  };

  const modeLabel = line ? '切换到柱状图' : '切换到折线图';
  const hasData = data !== null;
  const alertText = error ? `${error} · 显示上次统计` : '';

  return (
    <section ref={panel}
      className="r51-card ov-trend console-lift"
      aria-labelledby={titleId}
      aria-busy={loading}
    >
      <div className="ov-trend-head">
        <div className="ov-trend-titles">
          <h2 id={titleId} className="ov-trend-title">
            收件趋势
          </h2>
          <span className="ov-trend-sub">
            {hasData ? `北京时间 · 截至 ${slots.cutoff}` : '北京时间'}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" variant="outline" size="icon-sm" className="ml-auto size-[var(--console-control-height)]" aria-label={modeLabel}
              onClick={() => setLine(!line)}>
              <MorphIcon icon={line ? ChartColumn : ChartLine} size={16} aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{modeLabel}</TooltipContent>
        </Tooltip>
        <ConsoleFilter<RangeKey> label="收件统计时段" className="ov-trend-seg"
          options={[{ value: 'hourly', label: '24 小时' }, { value: 'daily', label: '7 天' }]}
          value={range} onChange={setRange} />
      </div>

      {hasData && error ? (
        <div className="ov-trend-alert" role="alert">
          <span className="ov-trend-alert-text">{alertText}</span>
          <button type="button" className="ov-trend-retry" onClick={onRetry}>
            重试
          </button>
        </div>
      ) : null}

      {hasData ? (
        <>
          <div className="ov-trend-readout">
            <span className="ov-trend-total">
              <b>{formatCount(total)}</b>
              <span>封来信</span>
            </span>
            <output className="ov-trend-picked" aria-live="polite" aria-atomic="true">
              <span>{selectedIndex === peakIndex && peakValue > 0 ? '峰值 · ' : ''}{selectedSlot?.full}</span>
              <b>{formatCount(selectedValue)}</b>
              <span>封</span>
              {selectedSlot?.partial ? <span className="ov-trend-pending">未结束</span> : null}
            </output>
          </div>

          <div className="ov-trend-chart">
            <div className="ov-trend-axis" aria-hidden="true">
              {axisTicks.map((tick, index) => (
                <span key={index}>{formatCount(tick)}</span>
              ))}
            </div>

            <div
              ref={barsRef}
              className="ov-trend-bars"
              onPointerDown={event => {
                if (!event.isPrimary || event.pointerType === 'mouse') return;
                const { left, width } = event.currentTarget.getBoundingClientRect();
                scrub.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left, width, index: -1 };
              }}
              onPointerMove={event => {
                const drag = scrub.current;
                if (!drag || drag.id !== event.pointerId || !drag.width) return;
                if (drag.index === -1) {
                  const dx = Math.abs(event.clientX - drag.x);
                  if (dx < 6 || dx < Math.abs(event.clientY - drag.y)) return;
                  // Capture only after horizontal intent. Taps still activate the
                  // button and vertical gestures scroll the surrounding page.
                  event.currentTarget.setPointerCapture(event.pointerId);
                }
                const ratio = (event.clientX - drag.left) / drag.width;
                const index = Math.max(0, Math.min(values.length - 1, Math.floor(ratio * values.length)));
                if (drag.index !== index) {
                  drag.index = index;
                  selectValue(index);
                }
              }}
              onPointerUp={() => { scrub.current = null; }}
              onPointerCancel={() => { scrub.current = null; }}
              role="group"
              aria-label={`${rangeLabel}各时段收到邮件数量`}
            >
              {line && values.length > 0 && (
                <svg className="ov-trend-line" aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
                  <defs>
                    <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                      <stop stopColor="currentColor" stopOpacity=".24" />
                      <stop offset="1" stopColor="currentColor" stopOpacity=".02" />
                    </linearGradient>
                  </defs>
                  <polygon points={`${50 / values.length},100 ${points} ${100 - 50 / values.length},100`} fill={`url(#${gradientId})`} />
                  <polyline points={points} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" fill="none" />
                </svg>
              )}
              {values.map((value, index) => {
                const selected = index === selectedIndex;
                const slot = activeSlots[index];
                const pct = topValue > 0 ? Math.min(100, (value / topValue) * 100) : 0;
                const edge = index === 0 ? 'start' : index === values.length - 1 ? 'end' : undefined;
                const ariaLabel = `${slot?.full ?? ''}${slot?.partial ? `，${partialLabel}` : ''}，收到 ${formatCount(value)} 封`;
                return (
                  <button
                    key={index}
                    type="button"
                    className="ov-trend-bar"
                    aria-pressed={selected}
                    aria-label={ariaLabel}
                    tabIndex={selected ? 0 : -1}
                    data-nonzero={value > 0 ? 'true' : 'false'}
                    data-edge={edge}
                    style={{ '--v': `${pct}%` } as CSSProperties}
                    onClick={() => selectValue(index)}
                    onFocus={() => selectValue(index)}
                    onPointerEnter={(event) => {
                      if (event.pointerType === 'mouse') selectValue(index);
                    }}
                    onKeyDown={(event) => onBarKeyDown(event, index)}
                  >
                    {line ? <span className="ov-trend-point" aria-hidden="true" /> : <span className="ov-trend-bar-fill" aria-hidden="true" />}
                    {selected ? (
                      <span className="ov-trend-bar-value" aria-hidden="true">
                        {formatCount(value)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {total === 0 ? (
              <span className="ov-trend-empty" aria-hidden="true">
                暂无收件记录
              </span>
            ) : null}

            <div
              className="ov-trend-ticks"
              aria-hidden="true"
              style={{ gridTemplateColumns: `repeat(${values.length}, minmax(0, 1fr))` }}
            >
              {activeSlots.map((slot, index) => {
                const show = range === 'daily' || HOURLY_TICK_INDEXES.has(index);
                const edge =
                  range === 'hourly' && index === 0
                    ? 'start'
                    : range === 'hourly' && index === values.length - 1
                      ? 'end'
                      : undefined;
                return (
                  <span key={index} className="ov-trend-tick" data-edge={edge}>
                    {show ? slot.short : ''}
                  </span>
                );
              })}
            </div>
          </div>

          <p className="ov-trend-note">{note}</p>
          {loading ? (
            <span className="ov-trend-sr" role="status">
              正在更新收件趋势
            </span>
          ) : null}
        </>
      ) : (
        <>
          {error ? null : (
            <div className="ov-trend-readout" aria-hidden="true">
              <span className="ov-trend-skel ov-trend-skel-total" />
              <span className="ov-trend-skel ov-trend-skel-picked" />
            </div>
          )}
          {error ? (
            <div className="ov-trend-state" role="alert">
              <p className="ov-trend-state-title">收件趋势加载失败</p>
              <p className="ov-trend-state-detail">{error}</p>
              <button type="button" className="ov-trend-retry" onClick={onRetry}>
                重试
              </button>
            </div>
          ) : (
            <div className="ov-trend-state" role="status">
              <p className="ov-trend-state-status">正在统计收件…</p>
            </div>
          )}
        </>
      )}
    </section>
  );
});
