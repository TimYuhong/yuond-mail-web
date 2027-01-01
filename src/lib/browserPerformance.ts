// Opt-in, local to the authenticated tab. Keep only durations and counters.
const destinations = ['aliases', 'vault', 'inbox'] as const;
type Destination = typeof destinations[number];
type Interaction = 'navigation' | 'preview' | 'scroll' | 'hover';
type Timing = { ready: number; request: number | null };

function empty() {
  return {
    frames: [] as number[],
    interactions: { navigation: [], preview: [], scroll: [], hover: [] } as Record<Interaction, number[]>,
    routes: { aliases: [], vault: [], inbox: [] } as Record<Destination, Timing[]>,
    animations: { open: [] as number[], close: [] as number[], cancelled: 0 },
    longTasksSupported: false, longTasks: 0, longest: 0,
    heap: null as number | null, peakHeap: 0,
  };
}

function append<T>(history: T[], value: T, limit = 30) {
  if (history.length === limit) history.shift();
  history.push(value);
}

let shell: HTMLElement | null = null;
let samples: ReturnType<typeof empty> | undefined;
let running = false;
let active: ReturnType<typeof observeBrowser> | undefined;
let pending: { route: Destination; request: number | null; cancel: () => void } | undefined;

export function samplePreview() {
  active?.sample('preview');
}

export function trackPreviewAnimation(animation: Animation, closing: boolean) {
  const session = active;
  if (!session) return;
  const start = typeof animation.startTime === 'number' ? animation.startTime : performance.now();
  if (start < session.since) return;
  const { animations } = session.data;
  animation.finished.then(() => {
    if (active === session) append(closing ? animations.close : animations.open, performance.now() - start);
  }, () => {
    if (active === session) animations.cancelled++;
  });
}

// Cache hits and shared reads have no independent request duration.
export function startListRead(route: Destination) {
  const current = pending;
  if (!current || current.route !== route || current.request !== null) return;
  const start = performance.now();
  return () => {
    if (pending === current && current.request === null) current.request = performance.now() - start;
  };
}

function sampleHeap(data: ReturnType<typeof empty>) {
  try {
    const bytes = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
    if (bytes && Number.isFinite(bytes) && bytes > 0) {
      data.heap = bytes;
      data.peakHeap = Math.max(data.peakHeap, bytes);
    }
  } catch { /* Some browsers restrict memory estimates. */ }
}

function observeBrowser(main: HTMLElement, data: ReturnType<typeof empty>) {
  const since = performance.now();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let frame: number | undefined;
  let previous: number | undefined;
  let until = 0;
  let kind: Interaction | undefined;

  function tick(timestamp: number) {
    frame = undefined;
    if (signal.aborted || document.hidden) return;
    if (previous !== undefined && timestamp > previous) {
      append(data.frames, timestamp - previous, 600);
      if (kind) append(data.interactions[kind], timestamp - previous, 600);
    }
    if (performance.now() < until) {
      previous = timestamp;
      frame = requestAnimationFrame(tick);
    } else {
      previous = undefined;
      sampleHeap(data);
    }
  }

  function sample(next?: Interaction) {
    const now = performance.now();
    // Moving rows can trigger hover and scroll during a preview or navigation.
    if (now < until && next !== 'navigation' && next !== 'preview' &&
        (kind === 'preview' || (kind === 'navigation' && pending))) return;
    kind = next;
    until = now + (next === 'preview' ? 320 : next === 'hover' || next === 'scroll' ? 300 : 1000);
    frame ??= requestAnimationFrame(tick);
  }

  function onClick(event: MouseEvent) {
    sample();
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        !(event.target instanceof Element)) return;
    const link = event.target.closest('nav a[href]');
    if (!link) return;
    pending?.cancel();
    const route = destinations.find(key => link.getAttribute('href') === '#/' + key);
    if (!route || location.hash.split('?')[0] === '#/' + route) return;

    const now = performance.now();
    const start = event.timeStamp > 0 && event.timeStamp <= now ? event.timeStamp : now;
    const matches = () => location.hash.split('?')[0] === '#/' + route;
    const leave = () => { if (!matches()) cancel(); };
    let entered = false;
    const changes = new MutationObserver(() => {
      // Capture precedes HashRouter. Only count the first matching list or empty state.
      if (!matches()) {
        if (entered) cancel();
        return;
      }
      entered = true;
      if (!main.querySelector('[data-route-ready="' + route + '"]')) return;
      append(data.routes[route], { ready: performance.now() - start, request: attempt.request });
      cancel();
      sample('navigation');
    });
    const timeout = window.setTimeout(cancel, 30_000);
    function cancel() {
      changes.disconnect();
      window.removeEventListener('popstate', leave);
      window.removeEventListener('hashchange', leave);
      window.clearTimeout(timeout);
      pending = undefined;
    }
    const attempt = { route, request: null, cancel };
    pending = attempt;
    sample('navigation');
    window.addEventListener('popstate', leave);
    window.addEventListener('hashchange', leave);
    changes.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-route-ready'] });
  }

  let observer: PerformanceObserver | undefined;
  try {
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      observer = new PerformanceObserver(list => {
        if (signal.aborted) return;
        for (const entry of list.getEntries()) {
          if (entry.startTime < since || entry.duration < 50) continue;
          data.longTasks++;
          data.longest = Math.max(data.longest, entry.duration);
        }
      });
      observer.observe({ type: 'longtask' });
      data.longTasksSupported = true;
    }
  } catch { data.longTasksSupported = false; }

  sampleHeap(data);
  const options = { capture: true, passive: true, signal };
  document.addEventListener('pointerover', e => {
    if (!e.pointerType || e.pointerType === 'mouse') sample('hover');
  }, options);
  document.addEventListener('scroll', () => sample('scroll'), options);
  document.addEventListener('keydown', () => sample(), options);
  document.addEventListener('click', onClick, options);
  return {
    data, since, sample,
    stop() {
      lifetime.abort();
      observer?.disconnect();
      pending?.cancel();
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
}

function visibility() {
  active?.stop();
  active = running && shell && samples && !document.hidden ? observeBrowser(shell, samples) : undefined;
}

export function setBrowserSampling(enable: boolean) {
  running = enable && !!shell;
  if (running) {
    samples ??= empty();
    document.addEventListener('visibilitychange', visibility);
  } else {
    document.removeEventListener('visibilitychange', visibility);
  }
  visibility();
}

export function clearBrowserSamples() {
  samples = running ? empty() : undefined;
  visibility();
}

export function mountBrowserSampling(main: HTMLElement | null) {
  shell = main;
  return () => {
    setBrowserSampling(false);
    shell = null;
    samples = undefined;
  };
}

// Snapshot only when the diagnostics panel reads it, never on every frame.
export function browserSamples() {
  if (!samples) return null;
  if (active) sampleHeap(samples);
  const snapshot: typeof samples = typeof structuredClone === 'function'
    ? structuredClone(samples) : JSON.parse(JSON.stringify(samples));
  return { ...snapshot, running };
}
