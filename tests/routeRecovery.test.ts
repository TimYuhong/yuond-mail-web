import assert from 'node:assert/strict';
import test from 'node:test';
import { isAssetFailure } from '../src/lib/routeRecovery.ts';

test('route recovery recognizes dynamic imports and CSS, not general API or render failures', () => {
  for (const error of [
    new TypeError('Failed to fetch dynamically imported module: https://example.test/page.js'),
    new TypeError('Importing a module script failed.'),
    new TypeError('error loading dynamically imported module: https://example.test/page.js'),
    new Error('Unable to preload JS for route.js'),
    new Error('Unable to preload CSS for ./page.css'),
  ]) assert.equal(isAssetFailure(error), true);
  for (const error of [new TypeError('Failed to fetch'), new Error('HTTP 503'), new Error('Render failed'), null]) {
    assert.equal(isAssetFailure(error), false);
  }
});
