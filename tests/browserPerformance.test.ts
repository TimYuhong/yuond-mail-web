import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  browserSamples, clearBrowserSamples, mountBrowserSampling, setBrowserSampling,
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
  expose('window', {
    setTimeout(fn: () => void) { timers.set(++seq, fn); return seq; },
    clearTimeout(n: number) { timers.delete(n); },
  });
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
    clock, timers, frames, cleanup,
    interact() { doc.dispatchEvent(new Event('pointerover')); },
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
