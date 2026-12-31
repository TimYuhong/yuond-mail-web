// Ephemeral, per authenticated shell. No performance entry names, DOM contents,
// URLs, account IDs or message data are kept or sent to the server.
const destinations = ['aliases', 'vault', 'inbox'] as const;
type Destination = typeof destinations[number];
const MAX_FRAMES = 600;
const MAX_SWITCHES = 30;

function empty() {
  return {
    frames: [] as number[],
    cursor: 0,
    routes: { aliases: [], vault: [], inbox: [] } as Record<Destination, number[]>,
    longTasksSupported: false,
    longTasks: 0,
    longest: 0,
    heap: null as number | null,
    peakHeap: 0,
  };
}

let samples = empty();
let running = false;
let detach: (() => void) | undefined;

function sampleHeap() {
  // Chromium's estimate may be quantized or shared. Never request a GC.
  let bytes: number | undefined;
  try {
    bytes = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
  } catch {
    return;
  }
  if (bytes && Number.isFinite(bytes) && bytes > 0) {
    samples.heap = bytes;
    samples.peakHeap = Math.max(samples.peakHeap, bytes);
  }
}

function observeBrowser(main: HTMLElement) {
  const data = samples;
  let frame: number | undefined;
  let previous: number | undefined;
  let until = 0;
  let observer: PerformanceObserver | undefined;
  let cancelRoute: (() => void) | undefined;
  let disposed = false;
  const active = () => !disposed && !document.hidden;

  function tick(timestamp: number) {
    frame = undefined;
    if (!active()) return;
    if (previous !== undefined && timestamp > previous) {
      data.frames[data.cursor] = timestamp - previous;
      data.cursor = (data.cursor + 1) % MAX_FRAMES;
    }
    if (timestamp < until) {
      previous = timestamp;
      frame = requestAnimationFrame(tick);
    } else {
      previous = undefined;
      sampleHeap();
    }
  }
  // No perpetual animation loop, and no React state writes on frame delivery.
  function interaction() {
    if (!active()) return;
    until = performance.now() + 1000;
    if (frame === undefined) frame = requestAnimationFrame(tick);
  }

  function onClick(event: MouseEvent) {
    interaction();
    if (!active() || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        !(event.target instanceof Element)) return;
    const link = event.target.closest('nav a[href]');
    if (!link) return;
    cancelRoute?.();
    const route = destinations.find(key => link.getAttribute('href') === '#/' + key);
    if (!route || location.hash.split('?')[0] === '#/' + route) return;
    const now = performance.now();
    const start = event.timeStamp > 0 && event.timeStamp <= now ? event.timeStamp : now;
    const times = data.routes[route];
    const selector = '[data-route-ready="' + route + '"]';
    let paint: number | undefined;
    const changes = new MutationObserver(check);
    const timeout = window.setTimeout(cancel, 30_000);
    function cancel() {
      changes.disconnect();
      window.clearTimeout(timeout);
      if (paint !== undefined) cancelAnimationFrame(paint);
      cancelRoute = undefined;
    }
    function check() {
      if (!main.querySelector(selector)) return;
      changes.disconnect();
      // The second callback follows a paint opportunity for the committed
      // rows. Interrupted navigation and loading/error placeholders do not count.
      paint = requestAnimationFrame(() => {
        paint = requestAnimationFrame(() => {
          cancel();
          if (!active() || location.hash.split('?')[0] !== '#/' + route) return;
          const marker = main.querySelector(selector);
          if (!marker?.getClientRects().length) return;
          if (times.length === MAX_SWITCHES) times.shift();
          times.push(performance.now() - start);
          sampleHeap();
        });
      });
    }
    cancelRoute = cancel;
    changes.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-route-ready'] });
  }

  function visibility() {
    cancelRoute?.();
    observer?.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
    previous = frame = undefined;
    if (!active()) return;
    sampleHeap();
    try {
      if (typeof PerformanceObserver !== 'undefined' &&
          PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
        const since = performance.now();
        observer = new PerformanceObserver(list => {
          if (!active()) return;
          for (const entry of list.getEntries()) {
            if (entry.startTime < since || entry.duration < 50) continue;
            data.longTasks++;
            data.longest = Math.max(data.longest, entry.duration);
          }
        });
        observer.observe({ type: 'longtask' });
        data.longTasksSupported = true;
      }
    } catch {
      data.longTasksSupported = false;
    }
  }

  visibility();
  const events = ['pointerover', 'keydown', 'scroll'];
  for (const event of events) document.addEventListener(event, interaction, { capture: true, passive: true });
  document.addEventListener('click', onClick, true);
  document.addEventListener('visibilitychange', visibility);
  return () => {
    disposed = true;
    visibility();
    for (const event of events) document.removeEventListener(event, interaction, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('visibilitychange', visibility);
  };
}

let shell: HTMLElement | null = null;
export function setBrowserSampling(enable: boolean) {
  detach?.();
  detach = enable && shell ? observeBrowser(shell) : undefined;
  running = !!detach;
}

export function clearBrowserSamples() {
  samples = { ...empty(), longTasksSupported: samples.longTasksSupported };
  setBrowserSampling(running);
}

export function mountBrowserSampling(main: HTMLElement | null) {
  shell = main;
  setBrowserSampling(true);
  return () => {
    setBrowserSampling(false);
    shell = null;
    samples = empty();
  };
}

// Only the visible diagnostics panel reads snapshots. Keep sorting and
// formatting in that lazy chunk rather than in the frame/observer callbacks.
export function browserSamples() {
  if (running && !document.hidden) sampleHeap();
  const { frames, routes, ...other } = samples;
  return { ...other, running, frames: [...frames],
    routes: { aliases: [...routes.aliases], vault: [...routes.vault], inbox: [...routes.inbox] } };
}
