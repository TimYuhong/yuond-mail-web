export const MAX_TRUSTED_CLOCK_RTT_MS = 3000;
export const CLOCK_SAMPLE_TIMEOUT_MS = 3000;
export const MAX_PENDING_SSE_RENDERS = 64;
export const MAX_MEASURED_SSE_OTP_IDS = 256;

export interface ClockEstimate {
  /** Server UTC Unix ms minus client monotonic UTC ms (`performance.timeOrigin + performance.now()`). */
  offsetMs: number;
  rttMs: number;
  sampledAtMonoMs: number;
}

export type ClockSampleResult =
  | {
      status: 'ok';
      serverMs: number;
      rttMs: number;
      offsetMs: number;
    }
  | {
      status: 'unsupported' | 'aborted' | 'error';
    };

export interface PendingSseRenderEntry {
  msgId: number;
  address: string;
  sessionGen: number;
  addressEpoch: number;
  receivedPerfMs: number;
}

export interface SseClockCalibratorOptions {
  fetchSample: (signal: AbortSignal) => Promise<ClockSampleResult>;
  onMinRtt?: (rttMs: number) => void;
  isHidden?: () => boolean;
}

export interface SseClockCalibrator {
  startPreConnect: () => number;
  triggerPostConnect: (expectedGen?: number) => void;
  recalibrate: () => void;
  invalidate: () => void;
  dispose: () => void;
  getEstimate: () => ClockEstimate | null;
  estimateTransitMs: (serverEmitMs: number | null, receivedUtcMs: number) => number | null;
  hasStarted: () => boolean;
}

function hasTimeOriginNow(): boolean {
  return (
    typeof performance !== 'undefined' &&
    typeof performance.timeOrigin === 'number' &&
    Number.isFinite(performance.timeOrigin) &&
    performance.timeOrigin > 0 &&
    typeof performance.now === 'function'
  );
}

function defaultIsHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

export function getMonotonicUtcNowMs(): number {
  if (hasTimeOriginNow()) {
    return performance.timeOrigin + performance.now();
  }
  return Date.now();
}

export function getMonoNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function parseSseEmitMs(rawData: string): number | null {
  if (!rawData) return null;
  try {
    const parsed: unknown = JSON.parse(rawData);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const emitMs = (parsed as Record<string, unknown>).server_emit_ms;
    if (typeof emitMs !== 'number' || !Number.isFinite(emitMs) || emitMs <= 0) {
      return null;
    }
    return emitMs;
  } catch {
    return null;
  }
}

export function computeClockEstimate(
  serverMs: number,
  t0UtcMs: number,
  t1UtcMs: number,
  monoRttMs?: number
): { offsetMs: number; rttMs: number } | null {
  if (!Number.isFinite(serverMs) || serverMs <= 0) return null;
  if (!Number.isFinite(t0UtcMs) || !Number.isFinite(t1UtcMs)) return null;
  const rttMs =
    typeof monoRttMs === 'number' && Number.isFinite(monoRttMs) ? monoRttMs : t1UtcMs - t0UtcMs;
  if (!Number.isFinite(rttMs) || rttMs < 0 || rttMs > MAX_TRUSTED_CLOCK_RTT_MS) {
    return null;
  }
  const midpointUtcMs = t0UtcMs + rttMs / 2;
  const offsetMs = serverMs - midpointUtcMs;
  if (!Number.isFinite(offsetMs)) return null;
  return { offsetMs, rttMs };
}

export function estimateSseTransitMs(
  serverEmitMs: number | null,
  receivedUtcMs: number,
  estimate: ClockEstimate | null
): number | null {
  if (serverEmitMs === null || !estimate) return null;
  if (
    !Number.isFinite(serverEmitMs) ||
    serverEmitMs <= 0 ||
    !Number.isFinite(receivedUtcMs) ||
    !Number.isFinite(estimate.offsetMs) ||
    !Number.isFinite(estimate.rttMs) ||
    estimate.rttMs < 0 ||
    estimate.rttMs > MAX_TRUSTED_CLOCK_RTT_MS
  ) {
    return null;
  }
  const transitMs = receivedUtcMs + estimate.offsetMs - serverEmitMs;
  if (!Number.isFinite(transitMs) || transitMs < 0) return null;
  return transitMs;
}

export function enqueuePendingSseRender(
  queue: Map<number, PendingSseRenderEntry>,
  entry: PendingSseRenderEntry,
  maxSize: number = MAX_PENDING_SSE_RENDERS
): void {
  if (queue.has(entry.msgId)) {
    return;
  }
  if (maxSize <= 0) return;
  while (queue.size >= maxSize) {
    const oldest = queue.keys().next();
    if (oldest.done) break;
    queue.delete(oldest.value);
  }
  queue.set(entry.msgId, entry);
}

function isClippingOverflow(value: string): boolean {
  return value === 'hidden' || value === 'clip' || value === 'auto' || value === 'scroll';
}

export function isRenderedButtonUsable(btn: HTMLButtonElement | null): boolean {
  if (!btn || !btn.isConnected) return false;
  if (btn.disabled) return false;
  if (btn.getAttribute('aria-disabled') === 'true') return false;
  if (btn.hidden || btn.closest('[hidden]')) return false;
  if (typeof document !== 'undefined' && document.hidden) return false;

  const maybeCheckVisibility = (
    btn as HTMLButtonElement & {
      checkVisibility?: (options?: {
        checkOpacity?: boolean;
        checkVisibilityCSS?: boolean;
      }) => boolean;
    }
  ).checkVisibility;
  if (typeof maybeCheckVisibility === 'function') {
    try {
      if (!maybeCheckVisibility.call(btn, { checkOpacity: true, checkVisibilityCSS: true })) {
        return false;
      }
    } catch {
      // Ignore non-standard checkVisibility errors.
    }
  }

  if (typeof btn.getBoundingClientRect !== 'function') return false;
  const rect = btn.getBoundingClientRect();
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.right) ||
    !Number.isFinite(rect.bottom) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return false;
  }

  const rawVw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 0;
  const rawVh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 0;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const docVw = docEl && docEl.clientWidth > 0 ? docEl.clientWidth : 0;
  const docVh = docEl && docEl.clientHeight > 0 ? docEl.clientHeight : 0;
  const vw = rawVw > 0 && docVw > 0 ? Math.min(rawVw, docVw) : rawVw || docVw;
  const vh = rawVh > 0 && docVh > 0 ? Math.min(rawVh, docVh) : rawVh || docVh;
  if (vw <= 0 || vh <= 0) return false;

  let visibleLeft = Math.max(0, rect.left);
  let visibleTop = Math.max(0, rect.top);
  let visibleRight = Math.min(vw, rect.right);
  let visibleBottom = Math.min(vh, rect.bottom);
  if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) {
    return false;
  }

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let parent = btn.parentElement;
    while (
      parent &&
      typeof document !== 'undefined' &&
      parent !== document.body &&
      parent !== document.documentElement
    ) {
      const style = window.getComputedStyle(parent);
      const clipX = isClippingOverflow(style.overflowX);
      const clipY = isClippingOverflow(style.overflowY);
      if (clipX || clipY) {
        const pRect = parent.getBoundingClientRect();
        if (clipX) {
          visibleLeft = Math.max(visibleLeft, pRect.left);
          visibleRight = Math.min(visibleRight, pRect.right);
        }
        if (clipY) {
          visibleTop = Math.max(visibleTop, pRect.top);
          visibleBottom = Math.min(visibleBottom, pRect.bottom);
        }
        if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) {
          return false;
        }
      }
      if (style.position === 'fixed') {
        break;
      }
      parent = parent.parentElement;
    }
  }

  if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
    const cx = (visibleLeft + visibleRight) / 2;
    const cy = (visibleTop + visibleBottom) / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || (hit !== btn && !btn.contains(hit))) {
      return false;
    }
  }

  return true;
}

export function createSseClockCalibrator(options: SseClockCalibratorOptions): SseClockCalibrator {
  const isHidden = options.isHidden ?? defaultIsHidden;
  let generation = 0;
  let disposed = false;
  let unsupported = false;
  let startedForGen = false;
  let postConnectRequested = false;
  let samplesSettled = 0;
  let expectedSamples = 0;
  let rttReportedForGen = false;
  let best: ClockEstimate | null = null;
  let activeController: AbortController | null = null;
  let sample1Promise: Promise<void> | null = null;

  const invalidate = () => {
    generation += 1;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    startedForGen = false;
    postConnectRequested = false;
    samplesSettled = 0;
    expectedSamples = 0;
    rttReportedForGen = false;
    best = null;
    sample1Promise = null;
  };

  const runSample = async (gen: number, controller: AbortController): Promise<void> => {
    if (disposed || unsupported || gen !== generation || controller.signal.aborted) {
      return;
    }
    let result: ClockSampleResult;
    try {
      result = await options.fetchSample(controller.signal);
    } catch {
      result = { status: 'error' };
    }
    if (disposed || gen !== generation || controller.signal.aborted) {
      return;
    }
    if (result.status === 'unsupported') {
      unsupported = true;
      best = null;
      return;
    }
    if (result.status === 'aborted') {
      return;
    }
    if (
      result.status === 'ok' &&
      !isHidden() &&
      Number.isFinite(result.offsetMs) &&
      Number.isFinite(result.rttMs) &&
      result.rttMs >= 0 &&
      result.rttMs <= MAX_TRUSTED_CLOCK_RTT_MS
    ) {
      if (!best || result.rttMs < best.rttMs) {
        best = {
          offsetMs: result.offsetMs,
          rttMs: result.rttMs,
          sampledAtMonoMs: getMonoNowMs(),
        };
      }
    }
    samplesSettled += 1;
    if (!rttReportedForGen && samplesSettled >= expectedSamples && best && !isHidden()) {
      rttReportedForGen = true;
      options.onMinRtt?.(best.rttMs);
    }
  };

  const startPreConnect = (): number => {
    invalidate();
    if (disposed || unsupported || isHidden()) {
      return generation;
    }
    const gen = generation;
    const controller = new AbortController();
    activeController = controller;
    startedForGen = true;
    expectedSamples = 2;
    sample1Promise = runSample(gen, controller);
    return gen;
  };

  const recalibrate = (): void => {
    invalidate();
    if (disposed || unsupported || isHidden()) {
      return;
    }
    const gen = generation;
    const controller = new AbortController();
    activeController = controller;
    startedForGen = true;
    postConnectRequested = true;
    expectedSamples = 2;
    sample1Promise = runSample(gen, controller).then(() => {
      if (disposed || unsupported || gen !== generation || controller.signal.aborted || isHidden()) {
        return;
      }
      return runSample(gen, controller);
    });
  };

  const triggerPostConnect = (expectedGen?: number): void => {
    if (disposed || unsupported || isHidden()) return;
    if (expectedGen !== undefined && expectedGen !== generation) return;
    if (!startedForGen) {
      recalibrate();
      return;
    }
    if (postConnectRequested) return;
    const gen = generation;
    const controller = activeController;
    if (!controller || controller.signal.aborted) return;
    postConnectRequested = true;
    const prev = sample1Promise ?? Promise.resolve();
    void prev.then(() => {
      if (disposed || unsupported || gen !== generation || controller.signal.aborted || isHidden()) {
        return;
      }
      return runSample(gen, controller);
    });
  };

  return {
    startPreConnect,
    triggerPostConnect,
    recalibrate,
    invalidate,
    dispose: () => {
      disposed = true;
      invalidate();
    },
    getEstimate: () => (disposed || unsupported ? null : best),
    estimateTransitMs: (serverEmitMs: number | null, receivedUtcMs: number) =>
      estimateSseTransitMs(serverEmitMs, receivedUtcMs, disposed || unsupported ? null : best),
    hasStarted: () => startedForGen,
  };
}
