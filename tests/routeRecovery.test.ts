import assert from 'node:assert/strict';
import test from 'node:test';
import { isAssetFailure, reserveRecovery } from '../src/lib/routeRecovery.ts';

test('route recovery recognizes dynamic imports and CSS, not general API or render failures', () => {
  for (const error of [
    new TypeError('Failed to fetch dynamically imported module: https://example.test/page.js'),
    new TypeError('Importing a module script failed.'),
    new TypeError('error loading dynamically imported module: https://example.test/page.js'),
    new Error('Unable to preload CSS for ./page.css'),
  ]) assert.equal(isAssetFailure(error), true);
  for (const error of [new TypeError('Failed to fetch'), new Error('HTTP 503'), new Error('Render failed'), null]) {
    assert.equal(isAssetFailure(error), false);
  }
});

test('a reload requires a persisted reservation and cannot loop across routes', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  assert.equal(reserveRecovery(storage, 1000), true);
  assert.equal(reserveRecovery(storage, 60999), false);
  assert.equal(reserveRecovery(storage, 61000), true);
  assert.equal(reserveRecovery({ getItem: () => null, setItem: () => {} }, 1000), false);
});
