import assert from 'node:assert/strict';
import test from 'node:test';
import { sharedImport } from '../src/lib/lazyStyles.ts';

// CSS is now awaited inside the generated preload helper. The browser
// fixture also checks a second consumer during a failed shared CSS request.
test('failed speculative imports are evicted, overlapping callers share the retry', async () => {
  for (const type of ['CSS', 'JS']) {
    let calls = 0;
    const load = sharedImport(async () => {
      if (++calls === 1) throw new Error('Unable to preload ' + type + ' for mail');
      return 'module';
    });
    assert.equal(load.started(), false);
    const hover = load();
    assert.equal(load.started(), true);
    assert.equal(hover, load());
    await assert.rejects(hover, /Unable to preload/);
    assert.equal(load.started(), false);
    const retry = load();
    assert.equal(retry, load());
    assert.equal(await retry, 'module');
    assert.equal(await load(), 'module');
    assert.equal(calls, 2);
  }
});
