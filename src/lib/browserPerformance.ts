// Ephemeral, per authenticated shell. No performance entry names, DOM contents,
// URLs, account IDs or message data are kept or sent to the server.
const destinations = ['aliases', 'vault', 'inbox'] as const;
type Destination = typeof destinations[number];
type Interaction = 'navigation' | 'preview' | 'scroll' | 'hover';
type Attempt = { route: Destination; request: number | null; focused: boolean };
type Breakdown = {
  request: number | null; prepare: number; ready: number;
  first: number | null; paint: number | null; interrupted: boolean; focused: boolean;
};
type Span = { start: number; end: number };
type Gap = Span & { focused: boolean; epoch: number; blocked: boolean };
const MAX_FRAMES = 600;
const MAX_SWITCHES = 30;

function series() {
  return { values: [] as number[], cursor: 0 };
}
function record(bucket: ReturnType<typeof series>, interval: number) {
  bucket.values[bucket.cursor] = interval;
  bucket.cursor = (bucket.cursor + 1) % MAX_FRAMES;
}

function append<T>(history: T[], value: T) {
  if (history.length === MAX_SWITCHES) history.shift();
  history.push(value);
}

const nearOneSecond = (delay: number) => delay >= 850 && delay <= 1150;
const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

// A single slow callback is ambiguous. Look for repeated near-1s intervals
// in the same visibility session, allowing late longtask delivery to correct it.
function scheduling(gaps: Gap[], supported: boolean) {
  let previous: Gap | undefined;
  let suspected = 0;
  let blocked = 0;
  let unfocused = 0;
  for (const gap of gaps) {
    if (!gap.focused) unfocused++;
    if (gap.blocked) blocked++;
    const ms = gap.end - gap.start;
    if (!supported || gap.blocked || !nearOneSecond(ms)) {
      previous = undefined;
      continue;
    }
    if (previous && previous.epoch === gap.epoch && gap.end - previous.end <= 30_000) suspected++;
    previous = gap;
  }
  return { count: gaps.length, blocked, unfocused, suspected };
}

function empty() {
  return {
    frames: series(),
    interactions: { navigation: series(), preview: series(), scroll: series(), hover: series() },
    routes: { aliases: [], vault: [], inbox: [] } as Record<Destination, number[]>,
    ready: { aliases: [], vault: [], inbox: [] } as Record<Destination, number[]>,
    animations: { open: [] as number[], close: [] as number[], cancelled: 0 },
    gaps: [] as Gap[],
    hiddenCount: 0,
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

let epoch = 0;
let hiddenAt = 0;

// Measure actual completion notifications, including scheduling delays.
// A reversal cancels an animation. It is never counted as a fast completion.
export function trackPreviewAnimation(animation: Animation, closing: boolean) {
  if (!running || document.hidden) return;
  const generation = epoch;
  // Both folds are anchored to the document timeline in ResizeObserver.
  // Starting a new stopwatch here would subtract work earlier in this frame.
  const anchor = animation.startTime;
  const start = typeof anchor === 'number' ? anchor : performance.now();
  // A fold mounted before hiding may get its first layout only on restore.
  if (start < hiddenAt) return;
  animation.finished.then(() => {
    if (generation !== epoch || document.hidden) return;
    append(closing ? samples.animations.close : samples.animations.open, performance.now() - start);
  }, () => {
    if (generation === epoch && !document.hidden) samples.animations.cancelled++;
  });
}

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
  let scheduled: number;
  let confirming = false;
  let focused = document.hasFocus();
  let intervalFocused = focused;
  let intervalKind: Interaction | undefined;
  const recentTasks: Span[] = [];
  let until = 0;
  let kind: Interaction | undefined;
  let previewUntil = 0;
  let observer: PerformanceObserver | undefined;
  let routeFrame: ((end: number) => void) | undefined;
  let cancelRoute: (() => void) | undefined;
  let disposed = false;
  const active = () => !disposed && !document.hidden;

  function focusChanged(event: Event) {
    focused = event.type === 'focus';
    if (!focused) {
      intervalFocused = false;
      if (pending) pending.focused = false;
    }
  }

  function tick(timestamp: number) {
    frame = undefined;
    if (!active()) return;
    // The delay to the very first callback can reveal throttling too, but
    // it isn't a complete frame interval and must not lower the reported FPS.
    const end = performance.now();
    if (end - scheduled >= 250) {
      const span = { start: scheduled, end };
      append(data.gaps, { ...span, focused: intervalFocused, epoch,
        blocked: recentTasks.some(task => overlaps(task, span)) });
    }
    routeFrame?.(end);
    if (previous !== undefined && timestamp > previous) {
      const delta = timestamp - previous;
      record(data.frames, delta);
      const owner = delta >= 250 ? intervalKind : kind;
      if (owner && !confirming) record(data.interactions[owner], delta);
    }
    // One extra callback after an isolated near-1Hz delay can distinguish
    // cadence from a single stall. Never keep the monitor awake indefinitely.
    const more = end < until;
    confirming = !more && !confirming && nearOneSecond(end - scheduled) && data.longTasksSupported;
    if (more || routeFrame || confirming) {
      scheduled = end;
      intervalKind = kind;
      intervalFocused = focused;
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
    confirming = false;
    until = now + duration;
    if (frame === undefined) {
      scheduled = now;
      intervalFocused = focused;
      intervalKind = next;
      frame = requestAnimationFrame(tick);
    } else if (now - scheduled < 250) {
      intervalKind = next;
    }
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
    const attempt: Attempt = { route, request: null, focused };
    let part: Breakdown | undefined;
    pending = attempt;
    sample('navigation');
    const selector = '[data-route-ready="' + route + '"]';
    const changes = new MutationObserver(check);
    let entered = false;
    const routeChanged = () => {
      if (!matches()) cancel();
    };
    const timeout = window.setTimeout(cancel, 30_000);
    function cancel() {
      if (attempt === pending) pending = undefined;
      if (part && part.paint === null) {
        part.interrupted = true;
        part.focused = attempt.focused;
      }
      changes.disconnect();
      window.removeEventListener('popstate', routeChanged);
      window.removeEventListener('hashchange', routeChanged);
      window.clearTimeout(timeout);
      routeFrame = undefined;
      cancelRoute = undefined;
    }
    const matches = () => active() && location.hash.split('?')[0] === '#/' + route;
    function check() {
      // Capture runs before HashRouter changes the URL. Once we have
      // entered the target, never resume this attempt on a later return.
      if (!matches()) {
        if (entered) cancel();
        return;
      }
      entered = true;
      if (!main.querySelector(selector)) return;
      changes.disconnect();
      const committed = performance.now();
      const ready = committed - start;
      const request = attempt.request;
      // Keep the DOM commit independently of rAF. Neither callback proves
      // presentation to the display. Preserve the original two-rAF total.
      const timing: Breakdown = {
        request, ready, prepare: Math.max(0, ready - (request ?? 0)),
        first: null, paint: null, interrupted: false, focused: attempt.focused,
      };
      part = data.latest[attempt.route] = timing;
      append(data.ready[attempt.route], ready);
      sample('navigation');
      // Reuse the interaction sampler. The second callback is diagnostic
      // only and must never delay the ready or first-frame readings.
      routeFrame = end => {
        if (!matches()) return cancel();
        timing.focused = attempt.focused;
        if (timing.first === null) {
          timing.first = end - committed;
          return;
        }
        if (!main.querySelector(selector)?.getClientRects().length) return cancel();
        timing.paint = end - committed;
        append(data.routes[attempt.route], end - start);
        cancel();
        sampleHeap();
      };
    }
    cancelRoute = cancel;
    window.addEventListener('popstate', routeChanged);
    window.addEventListener('hashchange', routeChanged);
    changes.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-route-ready'] });
  }

  function visibility() {
    epoch++;
    if (!disposed && document.hidden) {
      hiddenAt = performance.now();
      data.hiddenCount++;
    }
    focused = document.hasFocus();
    recentTasks.length = 0;
    cancelRoute?.();
    observer?.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
    previous = frame = undefined;
    kind = undefined;
    confirming = false;
    previewUntil = 0;
    if (!active()) return;
    sampleHeap();
    try {
      if (typeof PerformanceObserver !== 'undefined' &&
          PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
        const since = performance.now();
        const generation = epoch;
        observer = new PerformanceObserver(list => {
          if (!active() || generation !== epoch) return;
          for (const entry of list.getEntries()) {
            if (entry.startTime < since || entry.duration < 50) continue;
            const task = { start: entry.startTime, end: entry.startTime + entry.duration };
            append(recentTasks, task);
            for (const gap of data.gaps) if (overlaps(gap, task)) gap.blocked = true;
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
  window.addEventListener('focus', focusChanged);
  window.addEventListener('blur', focusChanged);
  document.addEventListener('click', onClick, true);
  document.addEventListener('visibilitychange', visibility);
  return () => {
    disposed = true;
    onPreview = undefined;
    visibility();
    for (const event of events) document.removeEventListener(event, interaction, true);
    window.removeEventListener('focus', focusChanged);
    window.removeEventListener('blur', focusChanged);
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
  hiddenAt = 0;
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
  const { frames, interactions, routes, latest, ready, animations, gaps, ...other } = samples;
  const snapshot: typeof latest = {};
  for (const key of destinations) if (latest[key]) snapshot[key] = { ...latest[key] };
  return { ...other, running, frames: [...frames.values], latest: snapshot,
    scheduling: scheduling(gaps, samples.longTasksSupported),
    animations: { open: [...animations.open], close: [...animations.close], cancelled: animations.cancelled },
    ready: { aliases: [...ready.aliases], vault: [...ready.vault], inbox: [...ready.inbox] },
    interactions: {
      navigation: [...interactions.navigation.values], preview: [...interactions.preview.values],
      scroll: [...interactions.scroll.values], hover: [...interactions.hover.values],
    },
    routes: { aliases: [...routes.aliases], vault: [...routes.vault], inbox: [...routes.inbox] } };
}
