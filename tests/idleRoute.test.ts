import assert from 'node:assert/strict';
import test from 'node:test';
import { idleRoute, scheduleIdleRoute } from '../src/lib/idleRoute.ts';
import { watchVisibility } from '../src/lib/visibleMotion.ts';

test('speculation selects one frequent destination and skips unrelated pages', () => {
  assert.equal(idleRoute('overview', true), 'inbox');
  assert.equal(idleRoute('overview', false), 'aliases');
  assert.equal(idleRoute('aliases', false), 'inbox');
  assert.equal(idleRoute('inbox', true), 'aliases');
  assert.equal(idleRoute('settings', true), null);
});

test('idle loading waits for visibility, checks policy again and cancels on departure', t => {
  const doc = Object.assign(new EventTarget(), { hidden: true, readyState: 'complete' });
  const timers = new Map<number, () => void>();
  const idle = new Map<number, (deadline: { timeRemaining: () => number }) => void>();
  let id = 0, calls = 0, allowed = true;
  const win = {
    setTimeout(f: () => void) { timers.set(++id, f); return id; },
    clearTimeout(n: number) { timers.delete(n); },
    requestIdleCallback(f: (deadline: { timeRemaining: () => number }) => void) { idle.set(++id, f); return id; },
    cancelIdleCallback(n: number) { idle.delete(n); },
  };
  Object.assign(globalThis, { document: doc, window: win });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); Reflect.deleteProperty(globalThis, 'document'); });
  const start = () => scheduleIdleRoute(() => allowed, () => calls++);
  const tick = () => { const run = [...timers.values()]; timers.clear(); run.forEach(f => f()); };
  const flush = (n: number) => { const run = [...idle.values()]; idle.clear(); run.forEach(f => f({ timeRemaining: () => n })); };
  const show = (v: boolean) => { doc.hidden = !v; doc.dispatchEvent(new Event('visibilitychange')); };
  const cancel = start();
  tick(); flush(20);
  assert.equal(calls, 0);
  show(true); tick(); show(false); flush(20);
  assert.equal(calls, 0);
  show(true); tick(); allowed = false; flush(20);
  assert.equal(calls, 0);
  allowed = true; show(true); tick(); flush(2);
  assert.equal(calls, 0);
  show(true); tick(); cancel?.(); flush(20);
  assert.equal(calls, 0);
  start(); tick(); flush(20); show(false); show(true); tick(); flush(20);
  assert.equal(calls, 1);
});

test('offscreen animation stops in background and ignores callbacks after unmount', t => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  let observe!: (entries: { isIntersecting: boolean }[]) => void;
  let disconnected = false;
  Object.assign(globalThis, { document: doc, IntersectionObserver: class {
    constructor(fn: typeof observe) { observe = fn; }
    observe() {}
    disconnect() { disconnected = true; }
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); Reflect.deleteProperty(globalThis, 'IntersectionObserver'); });
  const states: boolean[] = [];
  const cleanup = watchVisibility({} as Element, value => states.push(value));
  const show = (v: boolean) => { doc.hidden = !v; doc.dispatchEvent(new Event('visibilitychange')); };
  const intersect = (v: boolean) => observe([{ isIntersecting: v }]);
  intersect(true); show(false); intersect(false); show(true); intersect(true); intersect(false);
  cleanup(); intersect(true); show(false);
  assert.equal(disconnected, true);
  assert.deepEqual(states, [false, true, false, true, false]);
});
