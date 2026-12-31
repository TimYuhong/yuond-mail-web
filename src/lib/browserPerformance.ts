// Ephemeral, per authenticated shell. No performance entry names, DOM contents,
// URLs, account IDs or message data are kept or sent to the server.
const destinations = ['aliases', 'vault', 'inbox'] as const;
type Destination = typeof destinations[number];
type Interaction = 'navigation' | 'preview' | 'scroll' | 'hover';
type Attempt = { route: Destination; request: number | null };
type Breakdown = { request: number | null; prepare: number; paint: number };
const MAX_FRAMES = 600;
const MAX_SWITCHES = 30;

function series() {
  return { values: [] as number[], cursor: 0 };
}
function record(bucket: ReturnType<typeof series>, interval: number) {
  bucket.values[bucket.cursor] = interval;
  bucket.cursor = (bucket.cursor + 1) % MAX_FRAMES;
}

function empty() {
  return {
    frames: series(),
    interactions: { navigation: series(), preview: series(), scroll: series(), hover: series() },
    routes: { aliases: [], vault: [], inbox: [] } as Record<Destination, number[]>,
    latest: {} as Partial<Record<Destination, Breakdown>>,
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
let pending: Attempt | undefined;
let onPreview: (() => void) | undefined;

// Call at the point of a real toggle, including keyboard and plain-row clicks.
export function samplePreview() {
  onPreview?.();
}

// Only the first completed list read after a matching click is attributable.
// Cache hits and previously shared reads have no independent network timing.
export function startListRead(route: Destination) {
  const current = pending;
  if (!current || current.route !== route || current.request !== null) return;
  const start = performance.now();
  return () => {
    if (current === pending && current.request === null) current.request = performance.now() - start;
  };
}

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
  let kind: Interaction | undefined;
  let previewUntil = 0;
  let observer: PerformanceObserver | undefined;
  let cancelRoute: (() => void) | undefined;
  let disposed = false;
  const active = () => !disposed && !document.hidden;

  function tick(timestamp: number) {
    frame = undefined;
    if (!active()) return;
    if (previous !== undefined && timestamp > previous) {
      const delta = timestamp - previous;
      record(data.frames, delta);
      if (kind) record(data.interactions[kind], delta);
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
  function sample(next?: Interaction) {
    if (!active()) return;
    const now = performance.now();
    // A fold can move the mouse target and scroll its ancestors on every frame.
    if (next === 'preview') previewUntil = now + 320;
    if (next === 'navigation') previewUntil = 0;
    if (pending && kind === 'navigation' && now < until && (next === 'scroll' || next === 'hover')) return;
    // The document click/keydown capture precedes the React toggle. Do not
    // discard the interval spanning a second activation during a reversal.
    if (kind === 'preview' && now < previewUntil && next !== 'preview' && next !== 'navigation') return;
    const duration = next === 'preview' ? 320 : next === 'hover' || next === 'scroll' ? 300 : 1000;
    kind = next;
    until = now + duration;
    if (frame === undefined) frame = requestAnimationFrame(tick);
  }
  onPreview = () => sample('preview');
  function interaction(event: Event) {
    if (event.type === 'pointerover' && 'pointerType' in event && event.pointerType !== 'mouse') return;
    sample(event.type === 'pointerover' ? 'hover' : event.type === 'scroll' ? 'scroll' : undefined);
  }

  function onClick(event: MouseEvent) {
    sample();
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
    const attempt: Attempt = { route, request: null };
    pending = attempt;
    sample('navigation');
    const selector = '[data-route-ready="' + route + '"]';
    let paint: number | undefined;
    const changes = new MutationObserver(check);
    const timeout = window.setTimeout(cancel, 30_000);
    function cancel() {
      if (attempt === pending) pending = undefined;
      changes.disconnect();
      window.clearTimeout(timeout);
      if (paint !== undefined) cancelAnimationFrame(paint);
      cancelRoute = undefined;
    }
    function check() {
      if (!main.querySelector(selector)) return;
      changes.disconnect();
      const committed = performance.now();
      const request = attempt.request;
      // Include the destination frames even for navigation slower than one second.
      sample('navigation');
      // The second callback follows a paint opportunity for the committed
      // rows. Interrupted navigation and loading/error placeholders do not count.
      paint = requestAnimationFrame(() => {
        paint = requestAnimationFrame(() => {
          cancel();
          if (!active() || location.hash.split('?')[0] !== '#/' + route) return;
          const marker = main.querySelector(selector);
          if (!marker?.getClientRects().length) return;
          if (times.length === MAX_SWITCHES) times.shift();
          const finished = performance.now();
          times.push(finished - start);
          data.latest[attempt.route] = {
            request, prepare: Math.max(0, committed - start - (request ?? 0)), paint: finished - committed,
          };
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
    kind = undefined;
    previewUntil = 0;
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
    onPreview = undefined;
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
  const { frames, interactions, routes, latest, ...other } = samples;
  return { ...other, running, frames: [...frames.values], latest: { ...latest },
    interactions: {
      navigation: [...interactions.navigation.values], preview: [...interactions.preview.values],
      scroll: [...interactions.scroll.values], hover: [...interactions.hover.values],
    },
    routes: { aliases: [...routes.aliases], vault: [...routes.vault], inbox: [...routes.inbox] } };
}
