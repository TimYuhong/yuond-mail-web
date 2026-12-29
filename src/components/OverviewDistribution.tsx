import { Fragment, useId, useState } from 'react';
import { SlidingSegments } from './SlidingSegments';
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

export function OverviewDistribution({
  external,
  vault,
  cloud,
  custom,
  loading,
}: OverviewDistributionProps) {
  const [mode, setMode] = useState<Mode>('purpose');
  const titleId = useId();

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

  const centerValue = initialLoading ? '…' : unifiedTotal !== null ? String(unifiedTotal) : '—';
  const centerLabel = initialLoading
    ? '加载中'
    : unifiedTotal !== null
      ? '全部地址'
      : anyMissing
        ? '数据不完整'
        : '合计不一致';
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
        <SlidingSegments selection={mode} className="op-seg-tabs ov-dist-switch" role="group" aria-label="统计维度">
          <button
            type="button"
            className="op-seg-tab"
            data-active={mode === 'source'}
            aria-pressed={mode === 'source'}
            onClick={() => setMode('source')}
          >
            按来源
          </button>
          <button
            type="button"
            className="op-seg-tab"
            data-active={mode === 'purpose'}
            aria-pressed={mode === 'purpose'}
            onClick={() => setMode('purpose')}
          >
            按用途
          </button>
        </SlidingSegments>
      </div>

      <div className="ov-dist-body">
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
            {firstShare !== null && (
              <circle
                className="ov-dist-ring-arc"
                cx="60"
                cy="60"
                r="51"
                pathLength="100"
                style={{ strokeDasharray: `${firstShare} 100` }}
              />
            )}
          </svg>
          <div className="ov-dist-center" aria-hidden="true">
            <strong data-size={centerSize}>{centerValue}</strong>
            <span>{centerLabel}</span>
          </div>
        </div>

        <div className="ov-dist-side">
          <div className="ov-dist-rows" aria-live="polite">
            {rows.map((row) => {
              const isEmpty = initialLoading || row.value === null;
              return (
                <Fragment key={row.key}>
                  <span className="ov-dist-legend" data-tone={row.tone}>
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
                </Fragment>
              );
            })}
          </div>
          {note && <p className="ov-dist-note">{note}</p>}
        </div>
      </div>
    </section>
  );
}
