import { ListHoverPill } from '@/components/ListHoverPill';
import { Suspense, lazy, useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusDot } from './MailBadges';
import type { CompareItemSpec } from './DeliveryCharts';
import type {
  DeliveryChannel,
  DeliveryStage,
  PerfMetricStats,
  PerfSnapshot,
  PerfTrend,
} from '../lib/perf';
import './delivery-timing.css';

const DeliveryCharts = lazy(() => import('./DeliveryCharts'));

interface DeliveryTimingPanelProps {
  snapshot: PerfSnapshot;
  activeWindowLabel: string;
}

interface ExactRowSpec extends CompareItemSpec {
  readonly tag?: { readonly text: string; readonly tone?: 'est' | 'accent' };
}

const SERVER_STAGES: readonly ExactRowSpec[] = [
  { key: 'server.idle_wait_ms', label: '同步调度等待', tag: { text: '批次' } },
  {
    key: 'server.sync_request_ms',
    label: '同步请求响应',
    note: '仅测 HTTP 响应，非归档',
    tag: { text: '非归档', tone: 'accent' },
  },
  { key: 'server.archive_lag_ms', label: '邮件归档延迟', tag: { text: '估算', tone: 'est' } },
  { key: 'server.event_wait_ms', label: '事件排队等待', tag: { text: '估算', tone: 'est' } },
  { key: 'server.event_dispatch_ms', label: '事件处理与发布' },
  {
    key: 'server.mail_to_dispatch_ms',
    label: '收件到事件发布',
    note: '同封邮件直接计时，非分位数相加，不等于浏览器收到',
    tag: { text: '估算', tone: 'est' },
  },
];

const SERVER_SUB_STAGES: readonly { readonly key: DeliveryStage; readonly label: string }[] = [
  { key: 'server.otp_ms', label: '验证码提取' },
  { key: 'server.event_prepare_ms', label: '事件组装' },
  { key: 'server.sse_queue_ms', label: '精确流排队' },
  { key: 'server.sse_auth_ms', label: '精确流鉴权' },
  { key: 'server.sse_send_ms', label: '精确流发送' },
];

const CLIENT_STAGES: readonly ExactRowSpec[] = [
  { key: 'client.island_fetch_ms', label: '灵动岛摘要请求' },
  { key: 'client.island_render_ms', label: '灵动岛渲染可见' },
  { key: 'client.island_ready_ms', label: 'SSE 至灵动岛就绪', tag: { text: '合并按批次' } },
  { key: 'client.mail_to_island_ms', label: '收件到灵动岛可用', tag: { text: '估算', tone: 'est' } },
];

const CHANNEL_ROWS: readonly ExactRowSpec[] = [
  { key: 'server.archive_custom_ms', label: '自建域名' },
  { key: 'server.archive_icloud_ms', label: 'iCloud 直连' },
  { key: 'server.archive_relay_ms', label: 'iCloud 转发' },
  { key: 'server.archive_unknown_ms', label: '未归类' },
];

const COMPARE_STAGE_SPECS: readonly CompareItemSpec[] = [
  ...SERVER_STAGES.map(({ key, label, note }) => ({ key, label, note })),
  ...CLIENT_STAGES.map(({ key, label, note }) => ({ key, label, note })),
];

const COMPARE_CHANNEL_SPECS: readonly CompareItemSpec[] = CHANNEL_ROWS.map(({ key, label }) => ({
  key,
  label,
}));

const TRACKED_METRIC_KEYS: readonly string[] = [
  ...SERVER_STAGES.map((s) => s.key),
  ...CLIENT_STAGES.map((s) => s.key),
  ...CHANNEL_ROWS.map((s) => s.key),
];

const TREND_WHITELIST: readonly string[] = [
  'server.archive_lag_ms',
  'server.event_wait_ms',
  'server.event_dispatch_ms',
  'client.island_ready_ms',
  'client.mail_to_island_ms',
];

const STAGE_LABELS: Record<string, string> = {
  'server.idle_wait_ms': '同步调度等待（批次）',
  'server.sync_request_ms': '同步请求响应（非归档）',
  'server.archive_lag_ms': '邮件归档延迟（估算）',
  'server.event_wait_ms': '事件排队等待（估算）',
  'server.event_dispatch_ms': '事件处理与发布',
  'server.mail_to_dispatch_ms': '收件到事件发布（估算）',
  'server.archive_custom_ms': '自建域名归档延迟（估算）',
  'server.archive_icloud_ms': 'iCloud 直连归档延迟（估算）',
  'server.archive_relay_ms': 'iCloud 转发归档延迟（估算）',
  'server.archive_unknown_ms': '未归类渠道归档延迟（估算）',
  'server.otp_ms': '验证码提取耗时',
  'server.event_prepare_ms': '事件组装耗时',
  'server.sse_queue_ms': '精确流排队耗时',
  'server.sse_auth_ms': '精确流鉴权耗时',
  'server.sse_send_ms': '精确流发送耗时',
};

const CHANNEL_LABELS: Record<DeliveryChannel, string> = {
  custom: '自建域名',
  icloud: 'iCloud 直连',
  relay: 'iCloud 转发',
  unknown: '未归类',
};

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

function formatExactMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return ms < 10 ? `${Number(ms.toFixed(1))} ms` : `${Math.round(ms).toLocaleString('en-US')} ms`;
}

function formatSlowTime(atMs: number): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return '—';
  const dt = new Date(atMs);
  if (Number.isNaN(dt.getTime())) return '—';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}:${p(dt.getSeconds())}`;
}

function getStats(metrics: Record<string, PerfMetricStats>, key: string): PerfMetricStats | null {
  const s = metrics[key];
  return s && Number.isFinite(s.count) && s.count > 0 ? s : null;
}

function hasAnyTrendSample(trend: PerfTrend | undefined): boolean {
  if (!trend || !Number.isFinite(trend.step_s) || trend.step_s <= 0) return false;
  for (const key of TREND_WHITELIST) {
    const arr = trend.series[key];
    if (Array.isArray(arr) && arr.some((b) => b !== null && Number.isFinite(b.count) && b.count > 0)) {
      return true;
    }
  }
  return false;
}

function ExactMetricList({
  title,
  rows,
  metrics,
}: {
  title: string;
  rows: readonly ExactRowSpec[];
  metrics: Record<string, PerfMetricStats>;
}) {
  return (
    <div className="dt-sec">
      <h4 className="dt-sec-title">{title}</h4>
      <div>
        {rows.map((spec) => {
          const stats = getStats(metrics, spec.key);
          const single = stats !== null && stats.count === 1;
          return (
            <div key={spec.key} className="dt-exact-row">
              <div className="dt-exact-head">
                <span className="dt-flex">
                  <span className="dt-exact-name">{spec.label}</span>
                  {spec.tag ? (
                    <span className={`dt-tag${spec.tag.tone ? ` is-${spec.tag.tone}` : ''}`}>
                      {spec.tag.text}
                    </span>
                  ) : null}
                </span>
                <span className="dt-exact-vals">
                  {!stats ? (
                    <span className="dt-exact-empty">暂无样本</span>
                  ) : single ? (
                    <span title={formatExactMs(stats.p50)}>
                      单次 <strong className="is-accent">{formatDurationMs(stats.p50)}</strong>
                    </span>
                  ) : (
                    <>
                      <span title={formatExactMs(stats.p50)}>
                        P50 <strong className="is-accent">{formatDurationMs(stats.p50)}</strong>
                      </span>
                      <span title={formatExactMs(stats.p95)}>
                        P95 <strong>{formatDurationMs(stats.p95)}</strong>
                      </span>
                      <span title={formatExactMs(stats.p99)}>
                        P99 <strong>{formatDurationMs(stats.p99)}</strong>
                      </span>
                      <span className="dt-exact-cnt">{stats.count.toLocaleString('en-US')}次</span>
                    </>
                  )}
                </span>
              </div>
              {spec.note ? <p className="dt-note">{spec.note}</p> : null}
            </div>
          );
        })}
        <ListHoverPill selector=".dt-exact-row" />
      </div>
    </div>
  );
}

export function DeliveryTimingPanel({
  snapshot,
  activeWindowLabel,
}: DeliveryTimingPanelProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [slowOpen, setSlowOpen] = useState(false);

  const delivery = snapshot.delivery;
  const trend = snapshot.trend;

  const activeMetricCount = useMemo(
    () => TRACKED_METRIC_KEYS.filter((k) => getStats(snapshot.metrics, k) !== null).length,
    [snapshot.metrics]
  );

  const activeServerSubs = useMemo(
    () =>
      SERVER_SUB_STAGES.flatMap((item) => {
        const stats = getStats(snapshot.metrics, item.key);
        return stats ? [{ ...item, stats }] : [];
      }),
    [snapshot.metrics]
  );

  const slowList = useMemo(
    () => (delivery ? [...delivery.slow].sort((a, b) => b.at_ms - a.at_ms) : []),
    [delivery]
  );

  const hasTrend = useMemo(() => hasAnyTrendSample(trend), [trend]);
  const hasWindowData = activeMetricCount > 0 || slowList.length > 0 || hasTrend;
  const windowTag = activeWindowLabel ? `窗口 ${activeWindowLabel}` : '当前窗口';

  // 1. Legacy server without delivery, trend, or delivery metrics.
  if (!delivery && !hasWindowData) {
    return (
      <section aria-label="投递与灵动岛耗时" className="r51-card dt-panel dt-one-line">
        <span className="r51-card-title dt-title">邮件投递与灵动岛耗时</span>
        <span className="dt-note">当前服务端未返回投递耗时数据</span>
      </section>
    );
  }

  // 2. Delivery tracking disabled and no samples in current window.
  if (delivery && !delivery.enabled && !hasWindowData) {
    return (
      <section aria-label="投递与灵动岛耗时" className="r51-card dt-panel dt-one-line">
        <span className="dt-flex">
          <span className="r51-card-title dt-title">邮件投递与灵动岛耗时</span>
          <span className="dt-pill is-warn">
            <StatusDot tone="warn" label="未启用" className="text-[11px]" />
          </span>
        </span>
        <span className="dt-note">未启用投递追踪，当前窗口暂无样本</span>
      </section>
    );
  }

  const compactCounts = delivery ? (
    <div className="dt-counts" aria-label="进程累计事件计数">
      <span className="dt-counts-label">进程累计</span>
      <span className="dt-counts-list">
        <span>
          尝试 <b>{delivery.processed.toLocaleString('en-US')}</b>
        </span>
        <span>
          采样 <b>{delivery.sampled.toLocaleString('en-US')}</b>
        </span>
        <span>
          重试 <b className={delivery.retried > 0 ? 'is-warn' : undefined}>{delivery.retried.toLocaleString('en-US')}</b>
        </span>
        <span>
          失败 <b className={delivery.failed > 0 ? 'is-err' : undefined}>{delivery.failed.toLocaleString('en-US')}</b>
        </span>
      </span>
    </div>
  ) : null;

  // 3. Enabled but no windowed samples yet.
  if (delivery && !hasWindowData) {
    return (
      <section aria-label="投递与灵动岛耗时" className="r51-card dt-panel">
        <div className="dt-head">
          <div className="dt-flex">
            <h3 className="r51-card-title dt-title">邮件投递与灵动岛耗时</h3>
            <span className="dt-pill is-accent">{windowTag}</span>
          </div>
          <span className="dt-pill">
            <StatusDot tone="ok" label="已启用" className="text-[11px]" />
          </span>
        </div>
        {compactCounts}
        <p className="dt-empty-msg">当前窗口暂无收件样本</p>
      </section>
    );
  }

  // 4. Visual-first layout: Norm A EChartCard pair (lazy-loaded) + compact counts & collapsible drawers.
  return (
    <section aria-label="投递与灵动岛耗时" className="r51-card dt-panel">
      <div className="dt-head">
        <div className="dt-flex">
          <h3 className="r51-card-title dt-title">邮件投递与灵动岛耗时</h3>
          <span className="dt-pill is-accent">{windowTag}</span>
        </div>
        {delivery ? (
          <span className={`dt-pill${delivery.enabled ? '' : ' is-warn'}`}>
            <StatusDot
              tone={delivery.enabled ? 'ok' : 'warn'}
              label={delivery.enabled ? '已启用' : '未启用'}
              className="text-[11px]"
            />
          </span>
        ) : null}
      </div>

      <Suspense
        fallback={
          <div className="dt-charts-deck">
            <Skeleton className="h-[326px] w-full rounded-[var(--ds-radius-dashboard)]" />
            <Skeleton className="h-[326px] w-full rounded-[var(--ds-radius-dashboard)]" />
          </div>
        }
      >
        <DeliveryCharts
          metrics={snapshot.metrics}
          trend={trend}
          stageSpecs={COMPARE_STAGE_SPECS}
          channelSpecs={COMPARE_CHANNEL_SPECS}
        />
      </Suspense>

      <div className="dt-meta-strip">
        {compactCounts}
        <p className="dt-note">
          同步响应不含归档；收件到灵动岛估算不含发件方投递且摘要返程无法精确计算；各阶段分位数独立，不可相加。
        </p>
      </div>

      <div className="dt-drawer">
        <button
          type="button"
          className="dt-toggle"
          aria-expanded={detailsOpen}
          aria-controls="delivery-stage-details"
          onClick={() => setDetailsOpen((prev) => !prev)}
        >
          <span className="dt-flex">
            <span className="dt-toggle-title">分阶段与分渠道精确数据</span>
            <span className="console-topbar-count">{activeMetricCount} 项有样本</span>
          </span>
          <span className="dt-toggle-right">
            <span>{detailsOpen ? '收起' : '展开'}</span>
            <ChevronDown
              className={`dt-chevron size-3.5${detailsOpen ? ' is-open' : ''}`}
              strokeWidth={1.7}
            />
          </span>
        </button>

        <div id="delivery-stage-details" hidden={!detailsOpen} className="dt-drawer-body">
          <div className="dt-exact-grid">
            <div className="dt-stack">
              <ExactMetricList title="服务端投递阶段" rows={SERVER_STAGES} metrics={snapshot.metrics} />
              {activeServerSubs.length > 0 ? (
                <div className="dt-sec">
                  <h4 className="dt-sec-title">事件与精确流细分</h4>
                  <div className="dt-sub-grid">
                    <ListHoverPill selector=".dt-sub-item" />
                    {activeServerSubs.map(({ key, label, stats }) => (
                      <div key={key} className="dt-sub-item">
                        <span>
                          {label}（{stats.count.toLocaleString('en-US')}）
                        </span>
                        <span className="dt-sub-val">
                          {stats.count === 1
                            ? `单次 ${formatDurationMs(stats.p50)}`
                            : `P50 ${formatDurationMs(stats.p50)} · P95 ${formatDurationMs(stats.p95)}`}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="dt-stack">
              <ExactMetricList title="前端灵动岛阶段" rows={CLIENT_STAGES} metrics={snapshot.metrics} />
              <ExactMetricList title="分渠道归档延迟（估算）" rows={CHANNEL_ROWS} metrics={snapshot.metrics} />
            </div>
          </div>
        </div>
      </div>

      {delivery ? (
        <div className="dt-drawer">
          <button
            type="button"
            className="dt-toggle"
            aria-expanded={slowOpen}
            aria-controls="delivery-slow-samples-panel"
            onClick={() => setSlowOpen((prev) => !prev)}
          >
            <span className="dt-flex">
              <span className="dt-toggle-title">最近慢样本</span>
              <span className="console-topbar-count">{slowList.length} 条</span>
            </span>
            <span className="dt-toggle-right">
              <span>{slowOpen ? '收起' : '展开'}</span>
              <ChevronDown
                className={`dt-chevron size-3.5${slowOpen ? ' is-open' : ''}`}
                strokeWidth={1.7}
              />
            </span>
          </button>

          <div id="delivery-slow-samples-panel" hidden={!slowOpen} className="dt-drawer-body">
            {slowList.length === 0 ? (
              <p className="dt-note">当前窗口暂无慢样本</p>
            ) : (
              <div>
                <div className="dt-slow-head" aria-hidden="true">
                  <span>时间</span>
                  <span>阶段</span>
                  <span>渠道</span>
                  <span className="dt-slow-head-ms">耗时</span>
                </div>
                {slowList.map((sample, idx) => (
                  <div
                    key={`${sample.at_ms}-${sample.stage}-${sample.channel}-${idx}`}
                    className="dt-slow-row"
                  >
                    <span className="dt-slow-time">{formatSlowTime(sample.at_ms)}</span>
                    <span className="dt-slow-stage">
                      {STAGE_LABELS[sample.stage] ?? sample.stage}
                    </span>
                    <span className="dt-slow-chan dt-tag">{CHANNEL_LABELS[sample.channel]}</span>
                    <span className="dt-slow-ms" title={formatExactMs(sample.ms)}>
                      {formatDurationMs(sample.ms)}
                    </span>
                  </div>
                ))}
                <ListHoverPill selector=".dt-slow-row" />
              </div>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
