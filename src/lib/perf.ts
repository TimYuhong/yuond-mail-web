import { api } from './api';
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

const ALLOWED_DELIVERY_STAGES: ReadonlySet<string> = new Set<string>([
  'server.idle_wait_ms',
  'server.sync_request_ms',
  'server.archive_lag_ms',
  'server.mail_to_dispatch_ms',
  'server.event_wait_ms',
  'server.event_dispatch_ms',
  'server.archive_custom_ms',
  'server.archive_icloud_ms',
  'server.archive_relay_ms',
  'server.archive_unknown_ms',
  'server.otp_ms',
  'server.event_prepare_ms',
  'server.sse_queue_ms',
  'server.sse_auth_ms',
  'server.sse_send_ms',
]);

const ALLOWED_DELIVERY_CHANNELS: ReadonlySet<string> = new Set<string>([
  'custom',
  'icloud',
  'relay',
  'unknown',
]);

const NEW_PERF_NAMES: ReadonlySet<string> = new Set<string>([
  'island_fetch_ms',
  'island_render_ms',
  'island_ready_ms',
  'mail_to_island_ms',
]);

const STRICT_METRIC_NAMES: ReadonlySet<string> = new Set<string>([
  'client.island_fetch_ms',
  'client.island_render_ms',
  'client.island_ready_ms',
  'client.mail_to_island_ms',
  'island_fetch_ms',
  'island_render_ms',
  'island_ready_ms',
  'mail_to_island_ms',
  'server.idle_wait_ms',
  'server.sync_request_ms',
  'server.archive_lag_ms',
  'server.mail_to_dispatch_ms',
  'server.event_wait_ms',
  'server.event_dispatch_ms',
  'server.archive_custom_ms',
  'server.archive_icloud_ms',
  'server.archive_relay_ms',
  'server.archive_unknown_ms',
]);

const MAX_DELIVERY_ITEMS = 200;
const ALLOWED_WINDOWS: ReadonlySet<number> = new Set<number>([300, 3600, 86400]);

const TREND_WINDOWS: Record<PerfWindowSeconds, { stepS: number; buckets: number }> = {
  300: { stepS: 5, buckets: 60 },
  3600: { stepS: 60, buckets: 60 },
  86400: { stepS: 1800, buckets: 48 },
};

const TREND_SERIES_WHITELIST: ReadonlySet<string> = new Set<string>([
  'server.archive_lag_ms',
  'server.event_wait_ms',
  'server.event_dispatch_ms',
  'client.island_ready_ms',
  'client.mail_to_island_ms',
]);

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

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function toFiniteNonNegative(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function unwrapPayload(raw: unknown): Record<string, unknown> | null {
  const top = asPlainObject(raw);
  if (!top) return null;
  if ('metrics' in top || 'resources' in top || 'window' in top) return top;
  if ('data' in top) {
    const inner = asPlainObject(top.data);
    if (inner && ('metrics' in inner || 'resources' in inner || 'window' in inner)) {
      return inner;
    }
  }
  return null;
}

function normalizeMetrics(raw: unknown): Record<string, PerfMetricStats> {
  const obj = asPlainObject(raw);
  if (!obj) return {};
  const result: Record<string, PerfMetricStats> = {};
  for (const [key, value] of Object.entries(obj)) {
    const item = asPlainObject(value);
    if (!item) continue;
    const count = toFiniteNonNegative(item.count);
    const p50 = toFiniteNonNegative(item.p50);
    const p95 = toFiniteNonNegative(item.p95);
    const p99 = toFiniteNonNegative(item.p99);
    if (STRICT_METRIC_NAMES.has(key)) {
      if (count === null || p50 === null || p95 === null || p99 === null) continue;
      if (p50 > p95 || p95 > p99) continue;
      const roundedCount = Math.round(count);
      if (roundedCount <= 0) continue;
      result[key] = { count: roundedCount, p50, p95, p99 };
      continue;
    }
    if (count === null && p50 === null && p95 === null && p99 === null) continue;
    result[key] = {
      count: Math.round(count ?? 0),
      p50: p50 ?? 0,
      p95: p95 ?? 0,
      p99: p99 ?? 0,
    };
  }
  return result;
}

function normalizeResources(raw: unknown): Record<string, number> {
  const obj = asPlainObject(raw);
  if (!obj) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      result[key] = value;
    }
  }
  return result;
}

function normalizeDeliveryEntries(raw: unknown, limit: number): DeliverySlowSample[] {
  const result: DeliverySlowSample[] = [];
  if (!Array.isArray(raw) || limit <= 0) return result;
  for (const entry of raw) {
    if (result.length >= limit) break;
    const item = asPlainObject(entry);
    if (!item) continue;
    const atMs = toFiniteNonNegative(item.at_ms);
    const ms = toFiniteNonNegative(item.ms);
    if (atMs === null || ms === null) continue;
    if (typeof item.stage !== 'string' || !ALLOWED_DELIVERY_STAGES.has(item.stage)) continue;
    if (typeof item.channel !== 'string' || !ALLOWED_DELIVERY_CHANNELS.has(item.channel)) continue;
    result.push({
      at_ms: atMs,
      stage: item.stage as DeliveryStage,
      ms,
      channel: item.channel as DeliveryChannel,
    });
  }
  return result;
}

function normalizeDelivery(raw: unknown): PerfDelivery | undefined {
  const obj = asPlainObject(raw);
  if (!obj || typeof obj.enabled !== 'boolean') return undefined;
  const processed = toFiniteNonNegative(obj.processed);
  const failed = toFiniteNonNegative(obj.failed);
  const retried = toFiniteNonNegative(obj.retried);
  const sampled = toFiniteNonNegative(obj.sampled);
  if (processed === null || failed === null || retried === null || sampled === null) {
    return undefined;
  }
  if (!Array.isArray(obj.slow)) return undefined;
  const slow = normalizeDeliveryEntries(obj.slow, MAX_DELIVERY_ITEMS);
  const delivery: PerfDelivery = {
    enabled: obj.enabled,
    processed: Math.round(processed),
    failed: Math.round(failed),
    retried: Math.round(retried),
    sampled: Math.round(sampled),
    slow,
  };
  if (Array.isArray(obj.samples)) {
    delivery.samples = normalizeDeliveryEntries(
      obj.samples,
      Math.max(0, MAX_DELIVERY_ITEMS - slow.length)
    );
  }
  return delivery;
}

function normalizeTrendBucket(raw: unknown): PerfTrendBucket | null {
  if (raw === null) return null;
  const item = asPlainObject(raw);
  if (!item) return null;
  const count = toFiniteNonNegative(item.count);
  const p50 = toFiniteNonNegative(item.p50);
  const p95 = toFiniteNonNegative(item.p95);
  if (count === null || p50 === null || p95 === null) return null;
  if (!Number.isInteger(count) || count <= 0) return null;
  if (p50 > p95) return null;
  return { count, p50, p95 };
}

function normalizeTrend(raw: unknown, windowSeconds: PerfWindowSeconds): PerfTrend | undefined {
  const obj = asPlainObject(raw);
  if (!obj) return undefined;
  const config = TREND_WINDOWS[windowSeconds];
  const stepS = toFiniteNonNegative(obj.step_s);
  const endMs = toFiniteNonNegative(obj.end_ms);
  if (stepS === null || stepS !== config.stepS) return undefined;
  if (endMs === null || !Number.isSafeInteger(endMs) || endMs <= 0) return undefined;
  const rawSeries = asPlainObject(obj.series);
  if (!rawSeries) return undefined;
  const series: PerfTrend['series'] = {};
  for (const [key, value] of Object.entries(rawSeries)) {
    if (!TREND_SERIES_WHITELIST.has(key)) continue;
    if (!Array.isArray(value) || value.length !== config.buckets) continue;
    series[key] = value.map(normalizeTrendBucket);
  }
  return { step_s: stepS, end_ms: endMs, series };
}

function extractErrorMessage(payload: unknown, status: number): string {
  const rec = asPlainObject(payload);
  if (rec) {
    const err = asPlainObject(rec.error);
    if (err && typeof err.message === 'string' && err.message.trim()) {
      return err.message.trim();
    }
    if (typeof rec.detail === 'string' && rec.detail.trim()) {
      return rec.detail.trim();
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim();
    }
  }
  return `HTTP ${status}`;
}

export function getPerformanceUrl(windowSeconds?: PerfWindowSeconds): string {
  const base = `${getMailBoxBase()}/performance`;
  if (windowSeconds === undefined) return base;
  const normalized = ALLOWED_WINDOWS.has(windowSeconds) ? windowSeconds : 300;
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

export async function fetchPerformance(
  windowSeconds: PerfWindowSeconds,
  signal?: AbortSignal
): Promise<PerfFetchResult> {
  const normalizedWindow: PerfWindowSeconds = ALLOWED_WINDOWS.has(windowSeconds)
    ? windowSeconds
    : 300;
  try {
    const res = await fetch(getPerformanceUrl(normalizedWindow), {
      method: 'GET',
      credentials: 'include',
      signal,
      headers: { Accept: 'application/json' },
    });

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { status: 'unsupported' };
    }

    if (res.status === 401) {
      api.onUnauthorized?.();
      return { status: 'error', message: '登录已过期，请重新登录' };
    }

    const text = await res.text();
    const trimmed = text.trim();
    let parsed: unknown = null;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        if (res.ok) {
          return { status: 'unsupported' };
        }
        parsed = null;
      }
    }

    if (!res.ok) {
      return { status: 'error', message: extractErrorMessage(parsed, res.status) };
    }

    const body = unwrapPayload(parsed);
    if (!body) {
      return { status: 'unsupported' };
    }

    const hasMetrics = asPlainObject(body.metrics) !== null;
    const hasResources = asPlainObject(body.resources) !== null;
    if (!hasMetrics && !hasResources) {
      return { status: 'unsupported' };
    }

    perfRecordDisabled = false;
    perfBatchDisabled = false;
    clockDisabled = false;
    const respWindow = toFiniteNonNegative(body.window) ?? normalizedWindow;

    const data: PerfSnapshot = {
      window: respWindow,
      metrics: normalizeMetrics(body.metrics),
      resources: normalizeResources(body.resources),
    };
    const delivery = normalizeDelivery(body.delivery);
    if (delivery) {
      data.delivery = delivery;
      deliveryConfigDisabled = !delivery.enabled;
      if (!delivery.enabled) {
        for (let i = perfQueue.length - 1; i >= 0; i--) {
          if (NEW_PERF_NAMES.has(perfQueue[i].name)) perfQueue.splice(i, 1);
        }
      } else {
        newPerfDisabled = false;
      }
    }
    const trend = normalizeTrend(body.trend, normalizedWindow);
    if (trend) data.trend = trend;

    return { status: 'ok', data };
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return { status: 'aborted' };
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : '加载性能指标失败',
    };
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
