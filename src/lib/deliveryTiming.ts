import { arrivalTraceReport, type ArrivalTrace } from './arrivalTrace';
import { enqueuePerfMetric, recordArrivalTrace, type PerfMetricName } from './perf';
import { getMonoNowMs, isRenderedButtonUsable } from './sseTiming';

export type DeliverySource =
  | 'initial'
  | 'live'
  | 'focus'
  | 'poll'
  | 'reconnect'
  | 'ui'
  | 'mutation';

export interface IslandBatchToken {
  id: number;
  sessionGen: number;
  startedAtMonoMs: number;
  seq: number;
  trace?: ArrivalTrace;
}

interface IslandCandidate {
  sessionGen: number;
  targetId: string;
  messageId: number | undefined;
  codeId: string | null;
  summaryAtMonoMs: number;
  mailAgeMs: number | null;
  expiresAt: number;
  batchId: number | null;
  sseStartedAtMonoMs: number | null;
  dedupeKey: string;
}

let nextBatchId = 1;
let pendingBatch: IslandBatchToken | null = null;
const activeBatches = new Map<number, IslandBatchToken>();
let candidate: IslandCandidate | null = null;
const measuredKeys = new Set<string>();
const MAX_MEASURED_KEYS = 256;

export function isPageForeground(): boolean {
  if (typeof document === 'undefined') return false;
  return !document.hidden && document.visibilityState !== 'hidden';
}

export function resetDeliveryTiming(): void {
  pendingBatch = null;
  activeBatches.clear();
  candidate = null;
  measuredKeys.clear();
}

export function clearIslandDeliveryPending(sessionGen: number): void {
  if (candidate?.sessionGen === sessionGen) candidate = null;
  if (pendingBatch?.sessionGen === sessionGen) pendingBatch = null;
  for (const [id, batch] of activeBatches) {
    if (batch.sessionGen === sessionGen) activeBatches.delete(id);
  }
}

export function discardIslandCandidate(sessionGen: number, targetId?: string): void {
  if (!candidate || candidate.sessionGen !== sessionGen) return;
  if (targetId !== undefined && candidate.targetId !== targetId) return;
  const batchId = candidate.batchId;
  candidate = null;
  if (batchId !== null) activeBatches.delete(batchId);
}

export function failIslandRequest(
  sessionGen: number,
  token: IslandBatchToken | null
): void {
  if (!token) return;
  activeBatches.delete(token.id);
  if (candidate?.sessionGen === sessionGen && candidate.batchId === token.id) {
    candidate = null;
  }
}

export function noteSseSignal(sessionGen: number): void {
  if (!isPageForeground()) return;
  const now = getMonoNowMs();
  if (pendingBatch && pendingBatch.sessionGen === sessionGen) {
    pendingBatch.seq += 1;
    return;
  }
  pendingBatch = {
    id: nextBatchId++,
    sessionGen,
    startedAtMonoMs: now,
    seq: 1,
  };
}

// An exact pushed row bypasses any outstanding recovery batch.
export function beginPushedArrival(sessionGen: number, startedAtMonoMs: number, trace?: ArrivalTrace) {
  if (!isPageForeground()) return null;
  const token = { id: nextBatchId++, sessionGen, startedAtMonoMs, seq: 1, trace };
  activeBatches.set(token.id, token);
  return token;
}

export function takeSseBatch(sessionGen: number): IslandBatchToken | null {
  if (!pendingBatch || pendingBatch.sessionGen !== sessionGen) return null;
  const token = pendingBatch;
  pendingBatch = null;
  activeBatches.set(token.id, token);
  return token;
}

export function isIslandBatchActive(token: IslandBatchToken | null): boolean {
  return Boolean(token && activeBatches.get(token.id) === token);
}

export function pruneExpiredIslandCandidate(
  sessionGen: number,
  targetId?: string
): boolean {
  if (!candidate || candidate.sessionGen !== sessionGen) return false;
  if (targetId !== undefined && candidate.targetId !== targetId) return false;
  if (Date.now() < candidate.expiresAt) return false;
  discardIslandCandidate(sessionGen, candidate.targetId);
  return true;
}

export function hasIslandCandidate(sessionGen: number, targetId: string): boolean {
  return candidate?.sessionGen === sessionGen && candidate.targetId === targetId;
}

export function recordIslandFetchMs(ms: number): void {
  if (!isPageForeground()) return;
  if (!Number.isFinite(ms) || ms < 0) return;
  enqueuePerfMetric('island_fetch_ms', ms);
}

export interface IslandSummaryTarget {
  id: string;
  messageId: number;
  codeId?: string;
  expiresAt: number;
}

export function noteIslandSummary(input: {
  sessionGen: number;
  source: DeliverySource;
  target: IslandSummaryTarget | null;
  mailAgeMs: number | null;
  batchToken: IslandBatchToken | null;
  nowMonoMs?: number;
}): void {
  const sampling = input.source === 'live' || input.source === 'poll';
  if (!sampling) {
    if (candidate?.sessionGen === input.sessionGen) {
      const nextId = input.target?.id ?? null;
      if (!nextId || nextId !== candidate.targetId) discardIslandCandidate(input.sessionGen);
    }
    return;
  }
  if (!isPageForeground()) {
    clearIslandDeliveryPending(input.sessionGen);
    return;
  }

  const batch =
    input.source === 'live' &&
    input.batchToken &&
    input.batchToken.sessionGen === input.sessionGen &&
    activeBatches.get(input.batchToken.id) === input.batchToken
      ? input.batchToken
      : null;
  const target = input.target;
  if (!target) {
    if (candidate?.sessionGen === input.sessionGen && batch && candidate.batchId === batch.id) {
      return;
    }
    if (batch) activeBatches.delete(batch.id);
    return;
  }
  if (input.source === 'live' && !batch) {
    if (
      candidate?.sessionGen === input.sessionGen &&
      (candidate.batchId === null || !activeBatches.has(candidate.batchId))
    ) {
      candidate = null;
    }
    return;
  }
  if (input.source === 'poll' && pendingBatch?.sessionGen === input.sessionGen) return;

  if (!Number.isFinite(target.expiresAt) || target.expiresAt <= Date.now()) {
    if (candidate?.sessionGen === input.sessionGen) discardIslandCandidate(input.sessionGen);
    if (batch) activeBatches.delete(batch.id);
    return;
  }

  const nextBatch = batch?.id ?? null;
  if (
    candidate?.sessionGen === input.sessionGen &&
    candidate.batchId !== null &&
    candidate.batchId !== nextBatch
  ) {
    activeBatches.delete(candidate.batchId);
  }
  const now = input.nowMonoMs ?? getMonoNowMs();
  candidate = {
    sessionGen: input.sessionGen,
    targetId: target.id,
    messageId: target.messageId,
    codeId: target.codeId ?? null,
    summaryAtMonoMs: now,
    mailAgeMs:
      input.mailAgeMs !== null && Number.isFinite(input.mailAgeMs) && input.mailAgeMs >= 0
        ? input.mailAgeMs
        : null,
    expiresAt: target.expiresAt,
    batchId: nextBatch,
    sseStartedAtMonoMs: batch?.startedAtMonoMs ?? null,
    dedupeKey: `${input.sessionGen}:${target.id}:${target.messageId}`,
  };
}

export interface IslandVisibleInput {
  sessionGen: number;
  targetId: string;
  messageId: number | undefined;
  codeId: string | null;
  usable: boolean;
  nowMonoMs?: number;
}

function emitMetric(name: PerfMetricName, ms: number): void {
  if (!isPageForeground()) return;
  if (!Number.isFinite(ms) || ms < 0) return;
  enqueuePerfMetric(name, ms);
}

export function reportIslandVisible(input: IslandVisibleInput): boolean {
  if (!input.usable || !isPageForeground()) return false;
  const current = candidate;
  if (!current || current.sessionGen !== input.sessionGen) return false;
  if (
    current.targetId !== input.targetId ||
    current.messageId !== input.messageId ||
    current.codeId !== input.codeId
  ) {
    discardIslandCandidate(current.sessionGen);
    return false;
  }
  const now = input.nowMonoMs ?? getMonoNowMs();
  if (!Number.isFinite(now) || now < current.summaryAtMonoMs) return false;
  if (Date.now() >= current.expiresAt) {
    discardIslandCandidate(current.sessionGen, current.targetId);
    return false;
  }
  if (measuredKeys.has(current.dedupeKey)) {
    discardIslandCandidate(current.sessionGen, current.targetId);
    return false;
  }

  while (measuredKeys.size >= MAX_MEASURED_KEYS) {
    const oldest = measuredKeys.values().next();
    if (oldest.done) break;
    measuredKeys.delete(oldest.value);
  }
  measuredKeys.add(current.dedupeKey);

  const batch =
    current.batchId !== null ? activeBatches.get(current.batchId) ?? null : null;
  candidate = null;
  if (current.batchId !== null) activeBatches.delete(current.batchId);

  const renderMs = now - current.summaryAtMonoMs;
  emitMetric('island_render_ms', renderMs);
  if (batch && current.sseStartedAtMonoMs !== null) {
    const readyMs = now - current.sseStartedAtMonoMs;
    emitMetric('island_ready_ms', readyMs);
    if (batch.trace && batch.seq === 1) {
      const report = arrivalTraceReport(batch.trace, current.targetId, readyMs, renderMs);
      if (report) recordArrivalTrace(report);
    }
  }
  if (current.mailAgeMs !== null) {
    emitMetric('mail_to_island_ms', current.mailAgeMs + renderMs);
  }
  return true;
}

export function computeMailAgeMs(
  raw: unknown,
  aliasId: number,
  messageId: number
): number | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const server = data.server_ms;
  if (typeof server !== 'number' || !Number.isFinite(server) || server <= 0) return null;
  if (!Array.isArray(data.items)) return null;
  for (const entry of data.items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (item.alias_id !== aliasId || item.message_id !== messageId) continue;
    const received = item.received_ms;
    if (typeof received !== 'number' || !Number.isFinite(received) || received <= 0) return null;
    const age = server - received;
    return Number.isFinite(age) && age >= 0 ? age : null;
  }
  return null;
}

export function hasUsableIslandAction(root: Element | null, codeArrival: boolean): boolean {
  if (!root) return false;
  const selector = codeArrival ? '.arrival-code-slot .op-code-copy' : '.op-arrival-open';
  const buttons = root.querySelectorAll<HTMLButtonElement>(selector);
  for (const button of buttons) {
    if (isRenderedButtonUsable(button)) return true;
  }
  return false;
}
