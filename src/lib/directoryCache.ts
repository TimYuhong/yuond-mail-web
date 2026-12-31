// 主号/域名目录短缓存：合并并发请求，订阅者独立取消，失效后旧请求不回填。
export const ACCOUNTS_CACHE_TTL_MS = 30_000;
export const DOMAINS_CACHE_TTL_MS = 5_000;

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  epoch: number;
}

interface InFlight {
  controller: AbortController;
  promise: Promise<unknown>;
  waiters: number;
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export class DirectoryCache {
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlight>();
  private epoch = 0;
  private eviction?: ReturnType<typeof setTimeout>;
  private sessionEpoch = 0;

  private readonly singlePage: boolean;
  constructor(options?: { now?: () => number; singlePage?: boolean }) {
    this.singlePage = !!options?.singlePage;
    this.now = options?.now ?? (() => Date.now());
  }

  load<T>(
    key: string,
    ttlMs: number,
    fetcher: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    fresh = false
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(createAbortError());
    const startEpoch = this.epoch;
    const startSessionEpoch = this.sessionEpoch;

    const cached = this.entries.get(key);
    if (!fresh && cached && cached.epoch === startEpoch && cached.expiresAt > this.now()) {
      return Promise.resolve(cached.value as T);
    }
    if (cached) this.entries.delete(key);

    let record = this.inFlight.get(key);
    if (!record) {
      const epoch = this.epoch;
      const sessionEpoch = this.sessionEpoch;
      const controller = new AbortController();
      const shared = fetcher(controller.signal).then((value) => {
        // 跨会话/退出必须隔离；普通失效仅禁止回填，仍可交付给原订阅者。
        if (controller.signal.aborted || this.sessionEpoch !== sessionEpoch) {
          throw createAbortError();
        }
        if (ttlMs > 0 && this.epoch === epoch) {
          // Drop sensitive list data even when the page is never visited again.
          if (this.singlePage) {
            this.entries.clear();
            clearTimeout(this.eviction);
            this.eviction = setTimeout(() => this.entries.clear(), ttlMs);
          }
          this.entries.set(key, { value, expiresAt: this.now() + ttlMs, epoch });
        }
        return value;
      });
      const created: InFlight = { controller, promise: shared, waiters: 0 };
      this.inFlight.set(key, created);
      shared
        .finally(() => {
          if (this.inFlight.get(key) === created) this.inFlight.delete(key);
        })
        .catch(() => {
          // 所有订阅者取消或忽略失败时避免未处理拒绝。
        });
      record = created;
    }

    const active = record;
    active.waiters += 1;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters = Math.max(0, active.waiters - 1);
        if (active.waiters === 0) {
          if (this.inFlight.get(key) === active) this.inFlight.delete(key);
          active.controller.abort();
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

      active.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          if (this.sessionEpoch !== startSessionEpoch) {
            reject(createAbortError());
            return;
          }
          resolve(value as T);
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

  peek<T>(key: string): T | undefined {
    const cached = this.entries.get(key);
    if (!cached) return undefined;
    if (cached.epoch !== this.epoch || cached.expiresAt <= this.now()) {
      if (cached.epoch === this.epoch) this.entries.delete(key);
      return undefined;
    }
    return cached.value as T;
  }

  // 普通失效（写入/手动刷新）：不中断底层 fetch，旧响应仅交付原订阅者且不回填缓存。
  invalidate(): void {
    clearTimeout(this.eviction);
    this.epoch += 1;
    this.entries.clear();
    this.inFlight.clear();
  }

  // 会话切换/退出/401：隔离跨会话响应并中断未完成请求。
  clearAll(): void {
    clearTimeout(this.eviction);
    this.epoch += 1;
    this.sessionEpoch += 1;
    this.entries.clear();
    const pending = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const item of pending) item.controller.abort();
  }
}

export const directoryCache = new DirectoryCache();
