import { api } from './api';
import type { arrivalTraceReport } from './arrivalTrace';
import { getMailBoxBase } from './runtime';
import {
  CLOCK_SAMPLE_TIMEOUT_MS,
  computeClockEstimate,
  getMonoNowMs,
  getMonotonicUtcNowMs,
  type ClockSampleResult,
} from './sseTiming';

export type PerfMetricName =
  | 'list_ms'
  | 'detail_ms'
  | 'cached_ms'
  | 'sse_transit_ms'
  | 'sse_render_ms'
  | 'sse_clock_rtt_ms'
  | 'island_fetch_ms'
  | 'island_render_ms'
  | 'island_ready_ms'
  | 'mail_to_island_ms';
export type PerfWindowSeconds = 300 | 3600 | 86400;

export interface PerfMetricStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
}

export type DeliveryChannel = 'custom' | 'icloud' | 'relay' | 'unknown';
export type DeliveryStage =
  | 'server.idle_wait_ms'
  | 'server.sync_request_ms'
  | 'server.archive_lag_ms'
  | 'server.mail_to_dispatch_ms'
  | 'server.event_wait_ms'
  | 'server.event_dispatch_ms'
  | 'server.archive_custom_ms'
  | 'server.archive_icloud_ms'
  | 'server.archive_relay_ms'
  | 'server.archive_unknown_ms'
  | 'server.otp_ms'
  | 'server.event_prepare_ms'
  | 'server.sse_queue_ms'
  | 'server.sse_auth_ms'
  | 'server.sse_send_ms';

export interface DeliverySlowSample {
  at_ms: number;
  stage: DeliveryStage;
  ms: number;
  channel: DeliveryChannel;
}

export interface PerfDelivery {
  enabled: boolean;
  processed: number;
  failed: number;
  retried: number;
  sampled: number;
  slow: DeliverySlowSample[];
  samples?: DeliverySlowSample[];
}

export interface PerfTrendBucket {
  count: number;
  p50: number;
  p95: number;
}

export interface PerfTrend {
  step_s: number;
  end_ms: number;
  series: Partial<Record<string, Array<PerfTrendBucket | null>>>;
}

export interface PerfSnapshot {
  window: number;
  metrics: Record<string, PerfMetricStats>;
  resources: Record<string, number>;
  delivery?: PerfDelivery;
  trend?: PerfTrend;
}

export type PerfFetchResult =
  | { status: 'ok'; data: PerfSnapshot }
  | { status: 'unsupported' }
  | { status: 'aborted' }
  | { status: 'error'; message: string };

const ALLOWED_PERF_NAMES: ReadonlySet<string> = new Set<string>([
  'list_ms',
  'detail_ms',
  'cached_ms',
  'sse_transit_ms',
  'sse_render_ms',
  'sse_clock_rtt_ms',
  'island_fetch_ms',
  'island_render_ms',
  'island_ready_ms',
  'mail_to_island_ms',
]);

const NEW_PERF_NAMES: ReadonlySet<string> = new Set<string>([
  'island_fetch_ms',
  'island_render_ms',
  'island_ready_ms',
  'mail_to_island_ms',
]);

const ALLOWED_WINDOWS: ReadonlySet<number> = new Set<number>([300, 3600, 86400]);

const MAX_PERF_BATCH_SIZE = 16;
const MAX_PERF_QUEUE_SIZE = 64;
const PERF_BATCH_FLUSH_MS = 250;

interface PerfSample {
  name: PerfMetricName;
  ms: number;
}

let perfRecordDisabled = false;
let perfBatchDisabled = false;
let newPerfDisabled = false;
let deliveryConfigDisabled = false;
let clockDisabled = false;

const perfQueue: PerfSample[] = [];
let queuedCsrf = '';
let perfFlushTimer: ReturnType<typeof setTimeout> | null = null;

function isAllowedPerfName(value: unknown): value is PerfMetricName {
  return typeof value === 'string' && ALLOWED_PERF_NAMES.has(value);
}

export function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function applyPerfConfig(delivery?: PerfDelivery): void {
  perfRecordDisabled = false;
  perfBatchDisabled = false;
  clockDisabled = false;
  if (!delivery) return;
  deliveryConfigDisabled = !delivery.enabled;
  if (delivery.enabled) {
    newPerfDisabled = false;
  } else {
    for (let i = perfQueue.length - 1; i >= 0; i--) {
      if (NEW_PERF_NAMES.has(perfQueue[i].name)) perfQueue.splice(i, 1);
    }
  }
}

export function normalizePerfWindow(seconds: PerfWindowSeconds): PerfWindowSeconds {
  return ALLOWED_WINDOWS.has(seconds) ? seconds : 300;
}

export function getPerformanceUrl(windowSeconds?: PerfWindowSeconds): string {
  const base = `${getMailBoxBase()}/performance`;
  if (windowSeconds === undefined) return base;
  const normalized = normalizePerfWindow(windowSeconds);
  return `${base}?window=${normalized}`;
}

export function getPerformanceClockUrl(): string {
  return `${getMailBoxBase()}/performance/clock`;
}

export async function fetchPerformanceClock(signal?: AbortSignal): Promise<ClockSampleResult> {
  if (clockDisabled) {
    return { status: 'unsupported' };
  }
  if (signal?.aborted) {
    return { status: 'aborted' };
  }
  if (typeof fetch !== 'function') {
    return { status: 'error' };
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timeoutId = setTimeout(() => controller.abort(), CLOCK_SAMPLE_TIMEOUT_MS);

  try {
    const t0UtcMs = getMonotonicUtcNowMs();
    const mono0 = getMonoNowMs();
    const res = await fetch(getPerformanceClockUrl(), {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      clockDisabled = true;
      return { status: 'unsupported' };
    }
    if (!res.ok) {
      return { status: 'error' };
    }

    const text = await res.text();
    const t1UtcMs = getMonotonicUtcNowMs();
    const mono1 = getMonoNowMs();
    const trimmed = text.trim();
    if (!trimmed) {
      return { status: 'error' };
    }

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { status: 'error' };
    }

    const top = asPlainObject(parsed);
    if (!top) {
      return { status: 'error' };
    }
    const inner = asPlainObject(top.data);
    const serverMsRaw = 'server_ms' in top ? top.server_ms : inner?.server_ms;
    if (typeof serverMsRaw !== 'number' || !Number.isFinite(serverMsRaw) || serverMsRaw <= 0) {
      return { status: 'error' };
    }

    const est = computeClockEstimate(serverMsRaw, t0UtcMs, t1UtcMs, mono1 - mono0);
    if (!est) {
      return { status: 'error' };
    }

    return {
      status: 'ok',
      serverMs: serverMsRaw,
      rttMs: est.rttMs,
      offsetMs: est.offsetMs,
    };
  } catch (err) {
    if (signal?.aborted) {
      return { status: 'aborted' };
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'error' };
    }
    return { status: 'error' };
  } finally {
    clearTimeout(timeoutId);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

// Only opt-in authenticated streams provide a trace key. Do not put this
// per-delivery report into the anonymous metric queue or retry across sessions.
export function recordArrivalTrace(report: NonNullable<ReturnType<typeof arrivalTraceReport>>): void {
  const csrf = api.csrfToken;
  if (!csrf || deliveryConfigDisabled || typeof fetch !== 'function' || document.hidden) return;
  try {
    void fetch(getPerformanceUrl() + '?trace=1', {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(report),
    }).catch(() => {});
  } catch {
    // Timing must never affect copy/open, including offline transitions.
  }
}

export function recordPerf(name: PerfMetricName, ms: number): void {
  if (perfRecordDisabled) return;
  if (!isAllowedPerfName(name)) return;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (typeof fetch !== 'function') return;

  const roundedMs = Math.round(ms * 100) / 100;

  const dispatch = () => {
    if (perfRecordDisabled) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const csrf = api.csrfToken;
    if (!csrf) return;

    try {
      void fetch(getPerformanceUrl(), {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({ name, ms: roundedMs }),
      })
        .then((res) => {
          if (res.status === 404 || res.status === 405 || res.status === 501) {
            perfRecordDisabled = true;
          }
        })
        .catch(() => {
          // Silent by design: never disrupt mail reading.
        });
    } catch {
      // Ignore synchronous runtime failures.
    }
  };

  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    window.setTimeout(dispatch, 0);
  } else {
    setTimeout(dispatch, 0);
  }
}

export function clearPerfQueue(): void {
  if (perfFlushTimer !== null) {
    clearTimeout(perfFlushTimer);
    perfFlushTimer = null;
  }
  perfQueue.length = 0;
  queuedCsrf = '';
}

function schedulePerfFlush(): void {
  if (perfFlushTimer !== null) return;
  perfFlushTimer = setTimeout(() => {
    perfFlushTimer = null;
    flushPerfQueue();
  }, PERF_BATCH_FLUSH_MS);
}

export function flushPerfQueue(): void {
  if (perfFlushTimer !== null) {
    clearTimeout(perfFlushTimer);
    perfFlushTimer = null;
  }
  if (perfQueue.length === 0) return;
  if (
    perfRecordDisabled ||
    perfBatchDisabled ||
    (typeof document !== 'undefined' && document.hidden) ||
    typeof fetch !== 'function'
  ) {
    clearPerfQueue();
    return;
  }
  const csrf = api.csrfToken;
  if (!csrf || (queuedCsrf && csrf !== queuedCsrf)) {
    clearPerfQueue();
    return;
  }

  const batch = perfQueue.splice(0, MAX_PERF_BATCH_SIZE);
  if (perfQueue.length === 0) {
    queuedCsrf = '';
  } else {
    schedulePerfFlush();
  }

  try {
    void fetch(getPerformanceUrl(), {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify({ samples: batch }),
    })
      .then((res) => {
        if (res.status === 404 || res.status === 405 || res.status === 501) {
          perfRecordDisabled = true;
          clearPerfQueue();
        } else if (res.status === 400 || res.status === 422) {
          const batchHasNew = batch.some((sample) => NEW_PERF_NAMES.has(sample.name));
          if (batchHasNew) {
            newPerfDisabled = true;
            const legacyBatch = batch.filter((sample) => !NEW_PERF_NAMES.has(sample.name));
            for (let i = perfQueue.length - 1; i >= 0; i--) {
              if (NEW_PERF_NAMES.has(perfQueue[i].name)) perfQueue.splice(i, 1);
            }
            if (legacyBatch.length > 0) {
              perfQueue.unshift(...legacyBatch);
              schedulePerfFlush();
            }
          } else {
            perfBatchDisabled = true;
            clearPerfQueue();
          }
        }
      })
      .catch(() => {
        // Silent by design: never disrupt mail reading.
      });
  } catch {
    // Ignore synchronous runtime failures.
  }
}

export function enqueuePerfMetric(name: PerfMetricName, ms: number): void {
  if (perfRecordDisabled || perfBatchDisabled) return;
  if (!isAllowedPerfName(name)) return;
  const isNew = NEW_PERF_NAMES.has(name);
  if (isNew && (newPerfDisabled || deliveryConfigDisabled)) return;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (typeof fetch !== 'function') return;
  const csrf = api.csrfToken;
  if (!csrf) return;

  if (queuedCsrf && queuedCsrf !== csrf) {
    clearPerfQueue();
  }
  queuedCsrf = csrf;

  const roundedMs = Math.round(ms * 100) / 100;
  while (perfQueue.length >= MAX_PERF_QUEUE_SIZE) {
    perfQueue.shift();
  }
  perfQueue.push({ name, ms: roundedMs });

  if (perfQueue.length >= MAX_PERF_BATCH_SIZE) {
    flushPerfQueue();
    return;
  }
  schedulePerfFlush();
}
