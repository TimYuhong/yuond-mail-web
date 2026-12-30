import { ListHoverPill } from './ListHoverPill';
import { memo, useId, useRef, useState, type FocusEvent, type PointerEvent } from 'react';
import { Button } from '@/components/ui/button';
import { StatValue } from './StatValue';
import { ConsoleFilter } from './ConsoleFilter';
import './overview-distribution.css';

interface OverviewDistributionProps {
  external: number | null;
  vault: number | null;
  cloud: number | null;
  custom: number | null;
  loading: boolean;
}

type Mode = 'purpose' | 'source';

interface DistributionRow {
  key: string;
  label: string;
  value: number | null;
  tone: 'a' | 'b';
}

function safeCount(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function percentText(value: number | null, total: number | null, loading: boolean): string {
  if (loading) return '…';
  if (value === null) return '未知';
  if (total === null) return '—';
  if (total === 0) return '0.0%';
  return `${((value / total) * 100).toFixed(1)}%`;
}

export const OverviewDistribution = memo(function OverviewDistribution({
  external,
  vault,
  cloud,
  custom,
  loading,
}: OverviewDistributionProps) {
  const [mode, setMode] = useState<Mode>('purpose');
  const titleId = useId();
  const legend = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);

  function resetSelection() {
    setPreview(null);
    setPinned(null);
  }

  // The ring and its keyboard-accessible legend share one selection.
  // Move only on a segment boundary, never on each mousemove.
  function interaction(key: string, arcIndex?: number) {
    return {
      onPointerEnter(event: PointerEvent) {
        if (event.pointerType === 'mouse') setPreview(key);
      },
      onPointerLeave() { setPreview(null); },
      onPointerCancel() { setPreview(null); },
      onClick() {
        // Pointing at the SVG and using the legend should leave Escape in the same scope.
        if (arcIndex !== undefined) {
          legend.current?.querySelectorAll('button')[arcIndex]?.focus({ preventScroll: true });
        }
        setPreview(null);
        setPinned(previous => previous === key ? null : key);
      },
    };
  }

  const ext = safeCount(external);
  const vaultCount = safeCount(vault);
  const cloudCount = safeCount(cloud);
  const customCount = safeCount(custom);

  const initialLoading =
    loading && ext === null && vaultCount === null && cloudCount === null && customCount === null;
  const anyMissing =
    ext === null || vaultCount === null || cloudCount === null || customCount === null;

  const purposeTotal = ext !== null && vaultCount !== null ? ext + vaultCount : null;
  const sourceTotal = cloudCount !== null && customCount !== null ? cloudCount + customCount : null;
  const unifiedTotal =
    purposeTotal !== null && sourceTotal !== null && purposeTotal === sourceTotal
      ? purposeTotal
      : null;

  const rows: DistributionRow[] =
    mode === 'purpose'
      ? [
          { key: 'external', label: '外部邮箱', value: ext, tone: 'a' },
          { key: 'vault', label: '自用收藏', value: vaultCount, tone: 'b' },
        ]
      : [
          { key: 'cloud', label: 'iCloud 隐私', value: cloudCount, tone: 'a' },
          { key: 'custom', label: '自建域名', value: customCount, tone: 'b' },
        ];

  const modeLabel = mode === 'purpose' ? '按用途' : '按来源';
  const firstValue = rows[0].value;
  const firstShare =
    unifiedTotal !== null && unifiedTotal > 0 && firstValue !== null
      ? (firstValue / unifiedTotal) * 100
      : null;

  const active = firstShare === null ? undefined :
    rows.find(row => row.key === (preview ?? pinned) && row.value);
  const centerValue = initialLoading ? '…' : String(active?.value ?? unifiedTotal ?? '—');
  const centerLabel = active?.label ?? (initialLoading
    ? '加载中'
    : unifiedTotal !== null
      ? '全部地址'
      : anyMissing
        ? '数据不完整'
        : '合计不一致');
  const centerSize =
    centerValue.length <= 4 ? 'lg' : centerValue.length <= 6 ? 'md' : centerValue.length <= 8 ? 'sm' : 'xs';

  const note =
    initialLoading || unifiedTotal !== null
      ? null
      : anyMissing
        ? '部分数据缺失，暂不显示合计与占比'
        : '两组统计合计不一致，暂不显示统一总数与占比';

  const describeValue = (value: number | null) =>
    initialLoading ? '…' : value === null ? '未知' : `${value} 个`;

  const diskLabel = initialLoading
    ? '邮箱地址分布加载中'
    : unifiedTotal !== null
      ? `环形图，${modeLabel}：${rows[0].label} ${describeValue(rows[0].value)}（${percentText(rows[0].value, unifiedTotal, false)}），${rows[1].label} ${describeValue(rows[1].value)}（${percentText(rows[1].value, unifiedTotal, false)}），合计 ${unifiedTotal} 个`
      : `环形图，${modeLabel}：${rows[0].label} ${describeValue(rows[0].value)}，${rows[1].label} ${describeValue(rows[1].value)}；${note ?? '暂不显示占比'}`;

  return (
    <section className="r51-card ov-distribution" aria-labelledby={titleId} aria-busy={loading}>
      <div className="ov-dist-head">
        <h2 className="ov-dist-title" id={titleId}>
          邮箱地址分布
        </h2>
        <ConsoleFilter<Mode> label="统计维度" className="ov-dist-switch"
          options={[{ value: 'source', label: '按来源' }, { value: 'purpose', label: '按用途' }]}
          value={mode} onChange={next => {
            resetSelection();
            setMode(next);
          }} />
      </div>

      <div className="ov-dist-body" onKeyDown={e => {
        if (e.key === 'Escape') resetSelection();
      }}>
        <div className="ov-dist-disk" role="img" aria-label={diskLabel}>
          <svg viewBox="0 0 120 120" aria-hidden="true" focusable="false">
            <circle
              className="ov-dist-ring-base"
              data-empty={firstShare === null}
              cx="60"
              cy="60"
              r="51"
              pathLength="100"
            />
            {firstShare !== null && rows.map((row, i) => {
              const share = i === 0 ? firstShare : 100 - firstShare;
              if (share <= 0) return null;
              return (
                <circle
                  key={row.tone}
                  className="ov-dist-ring-arc"
                  data-tone={row.tone}
                  data-active={active && active.key === row.key}
                  cx="60" cy="60" r="51" pathLength="100"
                  strokeDasharray={`${share} 100`}
                  strokeDashoffset={i === 0 ? 0 : -firstShare}
                  {...interaction(row.key, i)}
                />
              );
            })}
          </svg>
          <div className="ov-dist-center" aria-hidden="true">
            <strong data-size={centerSize}><StatValue value={centerValue} /></strong>
            <span>{centerLabel}</span>
          </div>
        </div>

        <div className="ov-dist-side">
          <div ref={legend} className="ov-dist-rows" aria-live="polite">
            <ListHoverPill selector=".ov-dist-row:enabled" />
            {rows.map((row) => {
              const isEmpty = initialLoading || row.value === null;
              const selectable = firstShare !== null && Boolean(row.value);
              return (
                <Button
                  key={row.key}
                  variant="ghost"
                  type="button"
                  className="ov-dist-row"
                  disabled={!selectable}
                  data-tone={row.tone}
                  data-active={active?.key === row.key}
                  aria-pressed={selectable ? pinned === row.key : undefined}
                  onFocus={(event: FocusEvent<HTMLButtonElement>) => {
                    if (event.currentTarget.matches(':focus-visible')) setPreview(row.key);
                  }}
                  onBlur={() => setPreview(null)}
                  {...(selectable ? interaction(row.key) : {})}
                >
                  <span className="ov-dist-legend">
                    <i className="ov-dist-dot" aria-hidden="true" />
                    <span className="ov-dist-name" title={row.label}>
                      {row.label}
                    </span>
                  </span>
                  <span className="ov-dist-pct">
                    {percentText(row.value, unifiedTotal, initialLoading)}
                  </span>
                  <span className="ov-dist-count">
                    <b data-placeholder={isEmpty ? 'true' : undefined}>
                      {initialLoading ? '…' : row.value === null ? '未知' : row.value}
                    </b>
                    {!isEmpty && ' 个'}
                  </span>
                </Button>
              );
            })}
          </div>
          {note && <p className="ov-dist-note">{note}</p>}
        </div>
      </div>
    </section>
  );
});
