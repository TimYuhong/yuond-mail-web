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
