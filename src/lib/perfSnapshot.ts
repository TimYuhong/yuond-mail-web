// The performance drawer already loads on demand. Keep its history and
// trend decoders out of the initial mail/notification bundle.
import { api } from './api';
import {
  applyPerfConfig, asPlainObject, getPerformanceUrl, normalizePerfWindow,
  type DeliveryChannel, type DeliverySlowSample, type DeliveryStage, type PerfDelivery,
  type PerfFetchResult, type PerfMetricStats, type PerfSnapshot, type PerfTrend,
  type PerfTrendBucket, type PerfWindowSeconds,
} from './perf';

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

export async function fetchPerformance(
  windowSeconds: PerfWindowSeconds,
  signal?: AbortSignal
): Promise<PerfFetchResult> {
  const normalizedWindow = normalizePerfWindow(windowSeconds);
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

    const respWindow = toFiniteNonNegative(body.window) ?? normalizedWindow;

    const data: PerfSnapshot = {
      window: respWindow,
      metrics: normalizeMetrics(body.metrics),
      resources: normalizeResources(body.resources),
    };
    const delivery = normalizeDelivery(body.delivery);
    if (delivery) data.delivery = delivery;
    applyPerfConfig(delivery);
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
