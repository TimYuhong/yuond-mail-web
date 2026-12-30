import { estimateSseTransitMs, MAX_TRUSTED_CLOCK_RTT_MS, type ClockEstimate } from './sseTiming';

export interface ArrivalSignalTime {
  startedAtMonoMs: number;
  receivedUtcMs: number;
  clock: ClockEstimate | null;
}

export interface ArrivalTrace {
  targetId: string;
  id: string;
  transitMs?: number;
  transitUpperMs?: number;
  uncertaintyMs?: number;
}

export const TRACE_CLOCK_MAX_AGE = 300_000;

// Keep the opaque, short-lived key only for a single confirmed delivery.
// A batched refresh can surface a different message, so it has no trace.
export function parseArrivalTrace(raw: unknown, targetId: string, at: ArrivalSignalTime): ArrivalTrace | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { id, message_id, alias_id, sent_ms } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) ||
      !Number.isSafeInteger(alias_id) || !Number.isSafeInteger(message_id) ||
      targetId !== alias_id + ':' + message_id ||
      typeof sent_ms !== 'number' || !Number.isFinite(sent_ms) || sent_ms <= 0) return;

  const trace: ArrivalTrace = { id, targetId };
  const { clock, startedAtMonoMs, receivedUtcMs } = at;
  if (!clock) return trace;
  const age = startedAtMonoMs - clock.sampledAtMonoMs;
  if (!(age >= 0 && age <= TRACE_CLOCK_MAX_AGE)) return trace;
  const transit = estimateSseTransitMs(sent_ms, receivedUtcMs, clock);
  // A midpoint calibration can put a loopback receipt just before its
  // emission. Preserve a feasible upper bound, never a negative or fake zero.
  const error = clock.rttMs / 2 + 1 + age * 0.0001;
  if (transit !== null && transit <= 30_000) {
    trace.transitMs = transit;
    // Midpoint estimate. Include timestamp quantisation and a drift allowance.
    trace.uncertaintyMs = error;
  } else if (transit === null && clock.rttMs >= 0 && clock.rttMs <= MAX_TRUSTED_CLOCK_RTT_MS &&
             Number.isFinite(receivedUtcMs) && receivedUtcMs > 0) {
    const delta = receivedUtcMs + clock.offsetMs - sent_ms;
    if (delta < 0 && delta + error > 0) trace.transitUpperMs = delta + error;
  }
  return trace;
}

const rounded = (x: number) => Math.round(x * 100) / 100;

export function arrivalTraceReport(trace: ArrivalTrace, targetId: string, readyMs: number, renderMs: number) {
  if (targetId !== trace.targetId || !Number.isFinite(readyMs) || !Number.isFinite(renderMs) ||
      readyMs > 60_000 || renderMs < 0 || readyMs < renderMs) return null;
  return {
    id: trace.id,
    ready_ms: rounded(readyMs),
    render_ms: rounded(renderMs),
    ...(trace.transitUpperMs !== undefined
      ? { transit_upper_ms: Math.ceil(trace.transitUpperMs * 100) / 100 }
      : {}),
    ...(trace.transitMs !== undefined && trace.uncertaintyMs !== undefined
      ? { transit_ms: rounded(trace.transitMs), uncertainty_ms: rounded(trace.uncertaintyMs) }
      : {}),
  };
}
