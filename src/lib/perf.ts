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
  | 'sse_clock_rtt_ms';
export type PerfWindowSeconds = 300 | 3600 | 86400;

export interface PerfMetricStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface PerfSnapshot {
  window: number;
  metrics: Record<string, PerfMetricStats>;
  resources: Record<string, number>;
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

    return {
      status: 'ok',
      data: {
        window: respWindow,
        metrics: normalizeMetrics(body.metrics),
        resources: normalizeResources(body.resources),
      },
    };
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
          perfBatchDisabled = true;
          clearPerfQueue();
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
