// Successful icons stay in the browser's private HTTP cache. For errors, keep
// only the domain and a short deadline in this tab, never a URL or a message.
export function createSenderIconFailures() {
  const ttl = 10_000;
  const misses = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function sweep() {
    timer = undefined;
    const now = Date.now();
    let next = Infinity;
    for (const [host, deadline] of misses) {
      if (deadline <= now || deadline > now + ttl) misses.delete(host);
      else next = Math.min(next, deadline);
    }
    if (misses.size) timer = setTimeout(sweep, next - now);
  }

  function has(host: string) {
    const remaining = (misses.get(host) ?? 0) - Date.now();
    return remaining > 0 && remaining <= ttl;
  }

  return {
    has,
    record(host: string) {
      // Multiple rows can receive the same error. Never extend its deadline.
      if (has(host)) return;
      misses.delete(host);
      if (misses.size >= 128) misses.delete(misses.keys().next().value!);
      misses.set(host, Date.now() + ttl);
      if (timer === undefined) timer = setTimeout(sweep, ttl);
    },
    forget(host: string) {
      if (misses.delete(host) && !misses.size) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
