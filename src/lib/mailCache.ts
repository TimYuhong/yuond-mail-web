import type { MailDetail } from './types';

export const MAIL_CACHE_MAX_ENTRIES = 30;
export const MAIL_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const MAIL_CACHE_TTL_MS = 5 * 60 * 1000;

export interface CachedMailContent {
  detail: MailDetail;
  html: string;
  htmlResolved: boolean;
}

export interface MailCacheLoadOptions {
  signal?: AbortSignal;
  cacheable?: boolean;
}

export interface MailCacheLoadResult {
  content: CachedMailContent;
  fromCache: boolean;
}

interface CacheRecord {
  key: string;
  address: string;
  msgId: number;
  value: CachedMailContent;
  bytes: number;
  storedAt: number;
}

interface InFlightRecord {
  address: string;
  controller: AbortController;
  promise: Promise<CachedMailContent>;
  waiters: number;
}

export function normalizeMailAddress(address: string): string {
  return address.trim().toLowerCase();
}

function makeCacheKey(normAddress: string, msgId: number): string {
  return `${normAddress}\0${msgId}`;
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export function estimateMailContentBytes(content: CachedMailContent): number {
  const { detail, html } = content;
  let chars =
    (detail.subject?.length || 0) +
    (detail.from?.length || 0) +
    (detail.to?.length || 0) +
    (detail.address?.length || 0) +
    (detail.received_at?.length || 0) +
    (detail.otp?.length || 0) +
    (detail.text?.length || 0) +
    (detail.html_url?.length || 0) +
    (html?.length || 0);

  if (Array.isArray(detail.attachments)) {
    for (const att of detail.attachments) {
      chars += (att.filename?.length || 0) + (att.content_type?.length || 0);
    }
  }

  return chars * 2 + 512;
}

export class MailContentCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  private readonly entries = new Map<string, CacheRecord>();
  private readonly inFlight = new Map<string, InFlightRecord>();
  private readonly addressEpochs = new Map<string, number>();
  private readonly keyEpochs = new Map<string, number>();
  private sessionEpoch = 0;
  private totalBytes = 0;

  constructor(options?: {
    maxEntries?: number;
    maxBytes?: number;
    ttlMs?: number;
    now?: () => number;
  }) {
    this.maxEntries = options?.maxEntries ?? MAIL_CACHE_MAX_ENTRIES;
    this.maxBytes = options?.maxBytes ?? MAIL_CACHE_MAX_BYTES;
    this.ttlMs = options?.ttlMs ?? MAIL_CACHE_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  private isExpired(record: CacheRecord, currentTime: number): boolean {
    return currentTime - record.storedAt > this.ttlMs;
  }

  private removeRecord(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  private pruneExpired(currentTime: number): void {
    for (const [key, record] of this.entries) {
      if (this.isExpired(record, currentTime)) {
        this.entries.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - record.bytes);
      }
    }
  }

  get(address: string, msgId: number): CachedMailContent | null {
    const normAddress = normalizeMailAddress(address);
    if (!normAddress || !Number.isFinite(msgId) || msgId <= 0) return null;
    const key = makeCacheKey(normAddress, msgId);
    const record = this.entries.get(key);
    if (!record) return null;
    if (this.isExpired(record, this.now())) {
      this.removeRecord(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, record);
    return record.value;
  }

  has(address: string, msgId: number): boolean {
    const normAddress = normalizeMailAddress(address);
    if (!normAddress || !Number.isFinite(msgId) || msgId <= 0) return false;
    const key = makeCacheKey(normAddress, msgId);
    const record = this.entries.get(key);
    if (!record) return false;
    if (this.isExpired(record, this.now())) {
      this.removeRecord(key);
      return false;
    }
    return true;
  }

  isInFlight(address: string, msgId: number): boolean {
    const normAddress = normalizeMailAddress(address);
    if (!normAddress || !Number.isFinite(msgId) || msgId <= 0) return false;
    return this.inFlight.has(makeCacheKey(normAddress, msgId));
  }

  getSessionEpoch(): number {
    return this.sessionEpoch;
  }

  set(
    address: string,
    msgId: number,
    value: CachedMailContent,
    expectedSessionEpoch?: number
  ): boolean {
    if (expectedSessionEpoch !== undefined && expectedSessionEpoch !== this.sessionEpoch) {
      return false;
    }
    const normAddress = normalizeMailAddress(address);
    if (!normAddress || !Number.isFinite(msgId) || msgId <= 0) return false;
    const currentTime = this.now();
    this.pruneExpired(currentTime);

    const key = makeCacheKey(normAddress, msgId);
    const bytes = estimateMailContentBytes(value);
    if (bytes > this.maxBytes) {
      this.removeRecord(key);
      return false;
    }

    this.removeRecord(key);

    while (
      this.entries.size >= this.maxEntries ||
      this.totalBytes + bytes > this.maxBytes
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeRecord(oldestKey);
    }

    this.entries.set(key, {
      key,
      address: normAddress,
      msgId,
      value,
      bytes,
      storedAt: currentTime,
    });
    this.totalBytes += bytes;
    return true;
  }

  load(
    address: string,
    msgId: number,
    fetcher: (signal: AbortSignal) => Promise<CachedMailContent>,
    options: MailCacheLoadOptions = {}
  ): Promise<MailCacheLoadResult> {
    const { signal, cacheable = true } = options;
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const cached = this.get(address, msgId);
    if (cached) {
      return Promise.resolve({ content: cached, fromCache: true });
    }

    const normAddress = normalizeMailAddress(address);
    const key = makeCacheKey(normAddress, msgId);

    let record = this.inFlight.get(key);
    if (!record) {
      const capturedSessionEpoch = this.sessionEpoch;
      const capturedAddrEpoch = this.addressEpochs.get(normAddress) ?? 0;
      const capturedKeyEpoch = this.keyEpochs.get(key) ?? 0;
      const controller = new AbortController();

      const sharedPromise = fetcher(controller.signal).then((content) => {
        const currentAddrEpoch = this.addressEpochs.get(normAddress) ?? 0;
        const currentKeyEpoch = this.keyEpochs.get(key) ?? 0;
        if (
          cacheable &&
          !controller.signal.aborted &&
          this.sessionEpoch === capturedSessionEpoch &&
          currentAddrEpoch === capturedAddrEpoch &&
          currentKeyEpoch === capturedKeyEpoch
        ) {
          this.set(normAddress, msgId, content);
        }
        return content;
      });

      const created: InFlightRecord = {
        address: normAddress,
        controller,
        promise: sharedPromise,
        waiters: 0,
      };
      this.inFlight.set(key, created);

      sharedPromise
        .finally(() => {
          if (this.inFlight.get(key) === created) {
            this.inFlight.delete(key);
          }
        })
        .catch(() => {
          // Prevent unhandled rejection when all callers abort or ignore prefetch failures.
        });

      record = created;
    }

    const activeRecord = record;
    activeRecord.waiters += 1;

    return new Promise<MailCacheLoadResult>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        activeRecord.waiters = Math.max(0, activeRecord.waiters - 1);
        if (activeRecord.waiters === 0) {
          if (this.inFlight.get(key) === activeRecord) {
            this.inFlight.delete(key);
          }
          activeRecord.controller.abort();
        }
        reject(createAbortError());
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      activeRecord.promise.then(
        (content) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve({ content, fromCache: false });
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        }
      );
    });
  }

  invalidateMessage(address: string, msgId: number): void {
    const normAddress = normalizeMailAddress(address);
    if (!normAddress || !Number.isFinite(msgId) || msgId <= 0) return;
    const key = makeCacheKey(normAddress, msgId);
    this.keyEpochs.set(key, (this.keyEpochs.get(key) ?? 0) + 1);
    this.removeRecord(key);
    const pending = this.inFlight.get(key);
    if (pending) {
      this.inFlight.delete(key);
      pending.controller.abort();
    }
  }

  invalidateAddress(address: string): void {
    const normAddress = normalizeMailAddress(address);
    if (!normAddress) return;
    this.addressEpochs.set(normAddress, (this.addressEpochs.get(normAddress) ?? 0) + 1);

    for (const [key, record] of this.entries) {
      if (record.address === normAddress) {
        this.entries.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - record.bytes);
      }
    }

    for (const [key, pending] of this.inFlight) {
      if (pending.address === normAddress) {
        this.inFlight.delete(key);
        pending.controller.abort();
      }
    }
  }

  clearAll(): void {
    this.sessionEpoch += 1;
    this.addressEpochs.clear();
    this.keyEpochs.clear();
    this.entries.clear();
    this.totalBytes = 0;

    for (const pending of this.inFlight.values()) {
      pending.controller.abort();
    }
    this.inFlight.clear();
  }

  getStats(): { count: number; bytes: number; inFlight: number } {
    this.pruneExpired(this.now());
    return {
      count: this.entries.size,
      bytes: this.totalBytes,
      inFlight: this.inFlight.size,
    };
  }
}

export const mailCache = new MailContentCache();
