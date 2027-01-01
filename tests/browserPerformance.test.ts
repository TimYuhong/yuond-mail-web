import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  browserSamples, clearBrowserSamples, mountBrowserSampling, samplePreview, setBrowserSampling, startListRead, trackPreviewAnimation,
} from '../src/lib/browserPerformance.ts';

function fixture(t: TestContext, supported = true) {
  const keep: Array<() => void> = [];
  function expose(key: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    keep.push(() => previous
      ? Object.defineProperty(globalThis, key, previous)
      : Reflect.deleteProperty(globalThis, key));
  }
  let time = 1000;
  let seq = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, () => void>();
  let mutation: (() => void) | undefined;
  let tasks: ((list: unknown) => void) | undefined;
  const location = { hash: '#/' };
  class Link extends EventTarget {
    hidden = false;
    hasFocus() { return true; }
    href = '';
    closest() { return this; }
    getAttribute() { return this.href; }
  }
  const doc = new Link();
  let ready = '';
  const main = {
    querySelector: (selector: string) => selector === '[data-route-ready="' + ready + '"]'
      ? { getClientRects: () => [{}] } : null,
  };
  const clock = { now: () => time, memory: supported ? { usedJSHeapSize: 4096 } : undefined };
  expose('performance', clock);
  expose('document', doc);
  expose('Element', Link);
  expose('location', location);
  expose('window', Object.assign(new EventTarget(), {
    setTimeout(fn: () => void) { timers.set(++seq, fn); return seq; },
    clearTimeout(n: number) { timers.delete(n); },
  }));
  expose('MutationObserver', class {
    constructor(fn: () => void) { mutation = fn; }
    observe() {}
    disconnect() { mutation = undefined; }
  });
  expose('PerformanceObserver', supported ? class {
    static supportedEntryTypes = ['longtask'];
    constructor(fn: (list: unknown) => void) { tasks = fn; }
    observe() {}
    disconnect() { tasks = undefined; }
  } : undefined);
  expose('requestAnimationFrame', (f: FrameRequestCallback) => { frames.set(++seq, f); return seq; });
  expose('cancelAnimationFrame', (n: number) => frames.delete(n));
  const cleanup = mountBrowserSampling(main as unknown as HTMLElement);
  t.after(() => { cleanup(); keep.forEach(f => f()); });
  return {
    clock, timers, frames, cleanup, location,
    interact() { doc.dispatchEvent(new Event('pointerover')); },
    touch() { doc.dispatchEvent(Object.assign(new Event('pointerover'), { pointerType: 'touch' })); },
    keydown() { doc.dispatchEvent(new Event('keydown')); },
    scroll() { doc.dispatchEvent(new Event('scroll')); },
    frame(ms = 16) {
      time += ms;
      const list = [...frames.values()];
      frames.clear();
      list.forEach(fn => fn(time));
    },
    show(visible: boolean) {
      doc.hidden = !visible;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
    observe(duration: number, ago = 0) {
      tasks?.({ getEntries: () => [{ startTime: time - ago, duration }] });
    },
    click(key: string) {
      doc.href = '#/' + key;
      doc.dispatchEvent(Object.defineProperty(new Event('click'), 'timeStamp', { value: time }));
      location.hash = doc.href;
    },
    commit(route: string) { ready = route; mutation?.(); },
  };
}

test('browser metrics sample interaction bursts only, without assuming a 60 Hz display', t => {
  const f = fixture(t);
  assert.equal(f.frames.size, 0);
  f.interact();
  f.interact();
  assert.equal(f.frames.size, 1);
  f.frame(33);
  f.frame(33);
  f.frame(33);
  assert.deepEqual(browserSamples().frames, [33, 33]);
  f.show(false);
  f.interact();
  f.observe(80);
  assert.equal(f.frames.size, 0);
  f.frame(5000);
  f.show(true);
  f.interact();
  f.frame(16);
  f.frame(8);
  assert.deepEqual(browserSamples().frames, [33, 33, 8]);
  f.observe(49);
  f.observe(52);
  f.observe(78);
  assert.equal(browserSamples().longest, 78);
  assert.equal(browserSamples().longTasks, 2);
  for (let i = 0; i < 605; i++) { f.interact(); f.frame(10); }
  assert.equal(browserSamples().frames.length, 600);
  f.frame(1200);
  assert.equal(f.frames.size, 0);
});

test('only a committed destination with a paint opportunity counts and the history stays bounded', t => {
  const f = fixture(t);
  f.click('aliases');
  f.commit('vault');
  f.frame(70);
  assert.deepEqual(browserSamples().routes.aliases, []);
  f.commit('aliases');
  f.frame(5);
  assert.deepEqual(browserSamples().routes.aliases, []);
  f.frame(16);
  assert.deepEqual(browserSamples().routes.aliases, [91]);
  f.click('inbox');
  f.commit('inbox');
  f.frame();
  f.click('vault');
  f.commit('vault');
  f.show(false);
  f.show(true);
  f.frame();
  f.frame();
  assert.deepEqual(browserSamples().routes.inbox, []);
  assert.deepEqual(browserSamples().routes.vault, []);
  for (let i = 0; i < 35; i++) {
    f.click('inbox');
    f.commit('inbox');
    f.frame(25);
    f.frame(15);
    f.click('aliases');
  }
  assert.deepEqual(browserSamples().routes.inbox, Array(30).fill(40));
  for (const cancel of f.timers.values()) cancel();
  assert.equal(f.timers.size, 0);
});

test('pause freezes samples, clear removes all readings and session cleanup releases listeners', t => {
  const f = fixture(t);
  f.clock.memory!.usedJSHeapSize = 8192;
  assert.equal(browserSamples().heap, 8192);
  f.clock.memory!.usedJSHeapSize = 4096;
  f.observe(100);
  f.click('aliases');
  assert.equal(browserSamples().peakHeap, 8192);
  setBrowserSampling(false);
  const frozen = browserSamples();
  f.clock.memory!.usedJSHeapSize = 32000;
  f.interact();
  f.observe(250);
  assert.deepEqual(browserSamples(), frozen);
  assert.equal(f.timers.size + f.frames.size, 0);
  clearBrowserSamples();
  assert.equal(browserSamples().heap, null);
  assert.equal(browserSamples().longTasks, 0);
  assert.equal(browserSamples().running, false);
  setBrowserSampling(true);
  assert.equal(browserSamples().heap, 32000);
  f.cleanup();
  f.interact();
  assert.equal(f.frames.size, 0);
  assert.equal(browserSamples().heap, null);
});

test('unsupported heap and long task APIs are distinct from zero measurements', t => {
  fixture(t, false);
  const latest = browserSamples();
  assert.equal(latest.heap, null);
  assert.equal(latest.longTasksSupported, false);
});

test('preview follows the actual toggle and does not count its scroll or hover as new interactions', t => {
  const f = fixture(t);
  f.touch();
  assert.equal(f.frames.size, 0);
  f.interact();
  f.frame();
  f.frame(14);
  samplePreview();
  f.frame();
  f.scroll();
  f.frame(22);
  f.interact();
  f.keydown();
  samplePreview();
  f.frame(24);
  f.frame(300);
  assert.equal(f.frames.size, 0);
  f.scroll();
  f.frame();
  f.frame(33);
  assert.deepEqual(browserSamples().interactions, {
    hover: [14], preview: [16, 22, 24, 300], scroll: [33], navigation: [],
  });
  clearBrowserSamples();
  assert.deepEqual(browserSamples().interactions.preview, []);
  setBrowserSampling(false);
  samplePreview();
  assert.equal(f.frames.size, 0);
});

test('slow paint remains visible and is separate from the successful list read', t => {
  const f = fixture(t);
  f.click('aliases');
  const stale = startListRead('aliases');
  f.click('inbox');
  assert.equal(startListRead('vault'), undefined);
  f.frame(10);
  const finish = startListRead('inbox');
  f.frame(80);
  stale?.();
  f.frame(12);
  finish?.();
  f.frame(25);
  f.commit('inbox');
  f.frame(16);
  f.frame(1000);
  const view = browserSamples();
  assert.deepEqual(view.latest, { inbox: {
    request: 92, prepare: 35, ready: 127, first: 16, paint: 1016, interrupted: false, focused: true,
  } });
  assert.deepEqual(view.ready.inbox, [127]);
  assert.equal(view.scheduling.suspected, 0);
  assert.deepEqual(view.routes.inbox, [1143]);
  assert.equal(view.interactions.navigation.at(-1), 1000);
  f.click('vault');
  f.commit('vault');
  f.frame();
  f.frame();
  assert.equal(browserSamples().latest.vault?.request, null);
  clearBrowserSamples();
  assert.deepEqual(browserSamples().latest, {});
});

test('DOM readiness remains independent of callback waits, focus and visibility interruptions', t => {
  const f = fixture(t);
  f.click('inbox');
  f.frame(12);
  window.dispatchEvent(new Event('blur'));
  f.commit('inbox');
  const snapshot = browserSamples();
  assert.deepEqual(snapshot.ready.inbox, [12]);
  assert.equal(snapshot.latest.inbox?.paint, null);
  assert.equal(snapshot.latest.inbox?.focused, false);
  f.frame(1000);
  assert.equal(browserSamples().latest.inbox?.first, 1000);
  assert.equal(snapshot.latest.inbox?.first, null);
  f.show(false);
  f.frame(5000);
  f.show(true);
  const data = browserSamples();
  assert.equal(data.hiddenCount, 1);
  assert.equal(data.scheduling.unfocused, 1);
  assert.equal(data.latest.inbox?.interrupted, true);
  assert.deepEqual(data.routes.inbox, []);
  assert.equal(data.scheduling.count, 1);
  assert.equal(f.timers.size + f.frames.size, 0);
});

test('only repeated visible delays without overlapping long tasks suggest throttling', t => {
  const f = fixture(t);
  f.interact();
  f.frame(1000);
  assert.deepEqual(browserSamples().frames, []);
  assert.equal(browserSamples().scheduling.suspected, 0);
  f.interact();
  f.frame(998);
  assert.equal(browserSamples().scheduling.suspected, 1);
  f.observe(60, 200);
  assert.equal(browserSamples().scheduling.blocked, 1);
  assert.equal(browserSamples().scheduling.suspected, 0);
  f.interact();
  f.frame(1000);
  f.show(false);
  f.show(true);
  f.interact();
  f.frame(1000);
  assert.equal(browserSamples().scheduling.suspected, 0);
  f.frame(32000);
  f.interact();
  f.frame(1000);
  assert.equal(browserSamples().scheduling.suspected, 0);
  clearBrowserSamples();
  assert.equal(browserSamples().scheduling.count, 0);
  assert.equal(browserSamples().hiddenCount, 0);
});

test('cannot infer throttling with no long task support', t => {
  const f = fixture(t, false);
  for (let i = 0; i < 33; i++) { f.interact(); f.frame(1000); }
  assert.equal(browserSamples().scheduling.count, 30);
  assert.equal(browserSamples().scheduling.suspected, 0);
});

test('animation finish, reversal and late notifications stay in their own session', async t => {
  const f = fixture(t);
  const start = (closing = false, startTime: number | null = null) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    trackPreviewAnimation({ finished: promise, startTime } as unknown as Animation, closing);
    return { resolve, reject };
  };
  // The document timeline tick preceded the observer callback by 20 ms.
  const first = start(false, f.clock.now() - 20);
  f.frame(234);
  first.resolve();
  const second = start(true);
  second.reject();
  await Promise.resolve();
  assert.deepEqual(browserSamples().animations, { open: [254], close: [], cancelled: 1 });
  const late = start();
  f.show(false);
  f.frame(1200);
  f.show(true);
  start(false, f.clock.now() - 1210).resolve();
  late.resolve();
  await Promise.resolve();
  assert.deepEqual(browserSamples().animations.open, [254]);
  const old = start(true);
  clearBrowserSamples();
  old.reject();
  await Promise.resolve();
  assert.deepEqual(browserSamples().animations, { open: [], close: [], cancelled: 0 });
});

test('a delayed navigation gets only one confirmation frame and retains its raw total', t => {
  const f = fixture(t);
  f.click('inbox');
  f.frame(80);
  f.commit('inbox');
  assert.equal(f.frames.size, 1);
  f.frame(12);
  assert.equal(browserSamples().latest.inbox?.first, 12);
  f.frame(1010);
  assert.equal(browserSamples().scheduling.suspected, 0);
  assert.equal(f.frames.size, 1);
  f.frame(990);
  assert.equal(f.frames.size, 0);
  const view = browserSamples();
  assert.deepEqual(view.ready.inbox, [80]);
  assert.deepEqual(view.routes.inbox, [1102]);
  assert.equal(view.scheduling.suspected, 1);
  assert.deepEqual(view.interactions.navigation, [12, 1010]);
  assert.equal(view.frames.at(-1), 990);

  clearBrowserSamples();
  f.click('aliases');
  f.commit('aliases');
  f.frame(1000);
  f.frame(1000);
  assert.deepEqual(browserSamples().routes.aliases, [2000]);
  assert.equal(browserSamples().scheduling.suspected, 1);
  assert.equal(f.frames.size, 0);
});

test('leaving a loading route via browser history or the router abandons that click', t => {
  const f = fixture(t);
  for (const event of ['popstate', 'hashchange', 'render']) {
    f.location.hash = '#/';
    f.click('aliases');
    f.commit('loading');
    f.location.hash = '#/settings';
    if (event === 'render') f.commit('settings');
    else window.dispatchEvent(new Event(event));
    assert.equal(f.timers.size, 0);
    f.location.hash = '#/aliases';
    f.commit('aliases');
    f.frame();
    f.frame();
    assert.deepEqual(browserSamples().ready.aliases, []);
    assert.deepEqual(browserSamples().routes.aliases, []);
  }
});
