import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sharedSignal } from '../src/lib/motionSignals.ts';
import { reconcileAliasItems } from '../src/lib/aliasReconcile.ts';

test('1,000 motion subscribers share one event source and leave no handler after 100 cycles', () => {
  let attached = 0;
  let notify: (() => void) | undefined;
  const subscribe = sharedSignal(listener => {
    assert.equal(++attached, 1);
    notify = listener;
    return () => { attached--; notify = undefined; };
  });
  let count = 0;
  const listener = () => { count++; };
  for (let i = 0; i < 100; i++) {
    const disposers = Array.from({ length: 1000 }, () => subscribe(listener));
    notify!();
    disposers.forEach(stop => { stop(); stop(); });
    assert.equal(attached, 0);
    assert.equal(notify, undefined);
  }
  assert.equal(count, 100000);
});

test('log refresh reuses stable rows but replaces changed nested fields and respects reordered IDs', () => {
  const old = Array.from({ length: 50 }, (_, id) => ({ id, attributes: { source: 'sync', ms: 12 } }));
  const next = structuredClone(old);
  assert.equal(reconcileAliasItems(old, next), old);
  next[2].attributes.ms = 100;
  next.reverse();
  const changed = reconcileAliasItems(old, next);
  assert.equal(changed[47], next[47]);
  assert.equal(changed[0], old[49]);
  assert.equal(old[2].attributes.ms, 12);
});

// Read the actual solid theme tokens. This covers the label pairs used by
// selected filters and primary actions, not arbitrary composited backgrounds.
const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
function palette(selector: string) {
  const start = css.indexOf('\n' + selector + ' {');
  assert.ok(start >= 0, selector);
  const block = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries(Array.from(block.matchAll(/--op-([\w-]+):\s*(#[\da-f]{3,6});/gi),
    ([, key, hex]) => [key, hex.length === 4 ? '#' + hex.slice(1).split('').map(c => c + c).join('') : hex]));
}
function luminance(hex: string) {
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const n = parseInt(hex.slice(i * 2 + 1, i * 2 + 3), 16) / 255;
    return sum + weight * (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
  }, 0);
}
for (const dark of [false, true]) {
  test('seven accent palettes retain filter and action text contrast in ' + (dark ? 'dark' : 'light') + ' mode', () => {
    const base = palette(dark ? '.dark' : ':root');
    for (const accent of ['teal', 'coral', 'amber', 'forest', 'iris', 'rose', 'carbon']) {
      const colors = { ...base };
      if (accent !== 'teal') {
        if (dark) Object.assign(colors, palette(':root.dark[data-accent]:not([data-accent="teal"])'));
        Object.assign(colors, palette(':root' + (dark ? '.dark' : '') + '[data-accent="' + accent + '"]'));
      }
      if (accent === 'carbon') Object.assign(colors, palette(dark ? ':root.dark[data-accent="carbon"]' : ':root[data-accent="carbon"]:not(.dark)'));
      for (const [fg, bg] of [['accent', 'tint'], ['action-text', 'action'], ['text-3', 'sheet']]) {
        const a = luminance(colors[fg]), b = luminance(colors[bg]);
        const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
        assert.ok(ratio >= 4.5, [accent, fg, bg, ratio].join(' '));
      }
    }
  });
}
