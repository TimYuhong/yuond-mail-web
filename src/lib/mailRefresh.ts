// One visible view shares a timer and a single trailing invalidation. The
// first signal stays quick, while a busy SSE stream cannot turn round-trip
// latency into a polling interval. Nothing runs without a signal.
export function createMailRefresh(load: () => Promise<void>) {
  const burstMs = 100;
  const minIntervalMs = 500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextStart = 0;
  let loading = false;
  let pending = false;
  let disposed = false;

  function schedule() {
    if (disposed) return;
    pending = true;
    if (loading || timer !== undefined) return;
    const delay = Math.max(burstMs, Math.min(minIntervalMs, nextStart - Date.now()));
    timer = setTimeout(run, delay);
  }

  async function run() {
    timer = undefined;
    if (disposed) return;
    loading = true;
    pending = false;
    nextStart = Date.now() + minIntervalMs;
    try {
      await load();
    } catch {
      // Views own error presentation. A failed refresh must not wedge future signals.
    } finally {
      loading = false;
      if (pending) schedule();
    }
  }

  return {
    schedule,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

// Stop a stalled snapshot read without cancelling the caller's navigation.
// A raced response can no longer replace a successful retry, even if the
// underlying fetch implementation ignores AbortSignal.
export async function readSnapshot<T>(
  signal: AbortSignal, load: (signal: AbortSignal) => Promise<T>, timeoutMs = 12_000
): Promise<T> {
  if (signal.aborted) throw signal.reason;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => {
    controller.abort(new DOMException('收件箱请求超时', 'TimeoutError'));
  }, timeoutMs);
  try {
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([stopped, load(controller.signal)]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}

// An invalidation may arrive while a previous summary is in flight. In that
// case discard the old response and perform just one trailing snapshot read.
// Retries are for failed reads only. Never replay a write to resolve a lost ACK.
export function createUnreadRefresh<T>(
  load: (signal: AbortSignal) => Promise<T>,
  publish: (summary: T) => void,
  active: () => boolean,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let pending = false;
  let invalidated = false;
  let retries = 0;

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function defer(delay: number) {
    timer = setTimeout(() => {
      timer = undefined;
      if (active()) void refresh(true);
    }, delay);
  }
  async function refresh(retry = false) {
    cancelTimer();
    if (!retry) retries = 0;
    if (request) {
      pending = true;
      invalidated = true;
      return;
    }
    const owner = new AbortController();
    request = owner;
    pending = false;
    invalidated = false;
    try {
      const summary = await readSnapshot(owner.signal, load);
      if (request !== owner) return;
      retries = 0;
      if (!invalidated) publish(summary);
    } catch {
      if (request !== owner) return;
      if (!pending && active() && retries < 2) defer(++retries * 1000);
    }
    request = undefined;
    if (pending && active()) defer(180);
  }
  return {
    refresh,
    // Pure delivery signals can outpace a slow read. Publish each completed
    // snapshot and catch up once. Flag changes still invalidate it outright.
    schedule(arrivalOnly = false) {
      if (request) {
        pending = true;
        if (!arrivalOnly) invalidated = true;
        retries = 0;
      }
      else if (timer === undefined || retries) {
        cancelTimer();
        retries = 0;
        defer(180);
      }
    },
    reset() {
      cancelTimer();
      request?.abort();
      request = undefined;
      pending = false;
      retries = 0;
    },
  };
}
