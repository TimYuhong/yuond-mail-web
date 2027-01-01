import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test, { type TestContext } from 'node:test';
import {
  browserSamples, clearBrowserSamples, mountBrowserSampling, samplePreview, setBrowserSampling, startListRead, trackPreviewAnimation,
} from '../src/lib/browserPerformance.ts';

function fixture(t: TestContext, supported = true, enable = true) {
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
    href = '';
    closest() { return this; }
    getAttribute() { return this.href; }
  }
  const doc = new Link();
  let ready = '';
  const main = {
    querySelector: (selector: string) => selector === '[data-route-ready="' + ready + '"]'
      ? {} : null,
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
  if (enable) setBrowserSampling(true);
  t.after(() => { cleanup(); keep.forEach(f => f()); });
  return {
    clock, timers, frames, cleanup, location,
    observers() {
      const listeners = ['click', 'pointerover', 'scroll', 'keydown', 'visibilitychange']
        .flatMap(event => getEventListeners(doc, event));
      return listeners.length + Number(!!tasks) + Number(!!mutation) + timers.size + frames.size;
    },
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
    observe(duration: number) {
      tasks?.({ getEntries: () => [{ startTime: time, duration }] });
    },
    click(key: string) {
      doc.href = '#/' + key;
      doc.dispatchEvent(Object.defineProperty(new Event('click'), 'timeStamp', { value: time }));
      location.hash = doc.href;
    },
    commit(route: string) { ready = route; mutation?.(); },
  };
}

test('mount and opening the panel do no work until sampling is explicitly enabled', t => {
  const f = fixture(t, true, false);
  assert.equal(browserSamples(), null);
  f.click('inbox');
  f.scroll();
  f.interact();
  f.keydown();
  samplePreview();
  assert.equal(startListRead('inbox'), undefined);
  assert.equal(f.observers(), 0);
  setBrowserSampling(true);
  f.click('vault');
  assert.ok(f.observers() > 0);
  f.show(false);
  assert.equal(f.observers(), 1); // Only the visibility listener remains.
  f.show(true);
  f.commit('vault');
  assert.deepEqual(browserSamples().routes.vault, []);
  setBrowserSampling(false);
  assert.equal(f.observers(), 0);
  setBrowserSampling(true);
  f.cleanup();
  assert.equal(f.observers(), 0);
  assert.equal(browserSamples(), null);
});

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

test('only committed destinations count and the route history stays bounded', t => {
  const f = fixture(t);
  f.click('aliases');
  f.commit('vault');
  f.frame(70);
  assert.deepEqual(browserSamples().routes.aliases, []);
  f.commit('aliases');
  assert.deepEqual(browserSamples().routes.aliases, [{ ready: 70, request: null }]);
  assert.equal(f.timers.size, 0);
  for (let i = 0; i < 35; i++) {
    f.click('inbox');
    f.frame(25);
    f.commit('inbox');
    f.click('aliases');
  }
  assert.deepEqual(browserSamples().routes.inbox, Array(30).fill({ ready: 25, request: null }));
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
  setBrowserSampling(true);
  assert.equal(browserSamples().heap, 32000);
  assert.equal(browserSamples().longTasks, 1);
  clearBrowserSamples();
  assert.equal(browserSamples().longTasks, 0);
  assert.equal(browserSamples().running, true);
  setBrowserSampling(false);
  clearBrowserSamples();
  assert.equal(browserSamples(), null);
  assert.equal(f.observers(), 0);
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

test('list readiness and request timing do not wait for rendering callbacks', t => {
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
  const view = browserSamples();
  assert.deepEqual(view.routes.inbox, [{ ready: 127, request: 92 }]);
  f.frame(16);
  f.frame(1000);
  assert.equal(f.frames.size, 0); // No extra frame to guess why the callback was delayed.
  assert.deepEqual(browserSamples().routes.inbox, view.routes.inbox);
  assert.equal(browserSamples().interactions.navigation.at(-1), 1000);
  f.click('vault');
  f.commit('vault');
  assert.equal(browserSamples().routes.vault[0].request, null);
  assert.deepEqual(view.routes.vault, []);
  clearBrowserSamples();
  assert.deepEqual(browserSamples().routes.inbox, []);
});

test('animation finish, reversal and late notifications stay in their own session', async t => {
  const f = fixture(t);
  const start = (closing = false, startTime: number | null = null) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    trackPreviewAnimation({ finished: promise, startTime } as unknown as Animation, closing);
    return { resolve, reject };
  };
  // Exclude folds started before opt-in. The next fold starts at the
  // document timeline tick, 20 ms before its observer callback.
  start(false, f.clock.now() - 1).resolve();
  f.frame(20);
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
    assert.deepEqual(browserSamples().routes.aliases, []);
  }
});
