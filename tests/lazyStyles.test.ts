import assert from 'node:assert/strict';
import test from 'node:test';
import { sharedImport } from '../src/lib/lazyStyles.ts';

test('a failed hover retries its own missing CSS before showing the cached module', async () => {
  let retries = 0;
  let calls = 0;
  function link(name: string, loaded = false) {
    return {
      rel: 'stylesheet', href: name, sheet: loaded ? {} : null,
      onload() {}, onerror() {},
      cloneNode() { return link(name); },
      replaceWith(next: ReturnType<typeof link>) {
        assert.equal(this.href, 'mail.css');
        links[links.indexOf(this)] = next;
        if (++retries === 1) next.onerror();
        else next.onload();
      },
    };
  }
  const links = [link('unrelated.css')];
  const mock = { head: { getElementsByTagName: () => links } };
  Object.defineProperty(globalThis, 'document', { value: mock, configurable: true });
  try {
    const open = sharedImport(async () => {
      if (!calls++) {
        links.push(link('shared.css', true), link('mail.css'));
        throw Error('Unable to preload CSS for mail.css');
      }
      return 'module';
    });
    await assert.rejects(open(), /preload CSS/);
    await assert.rejects(open(), /preload CSS/);
    assert.equal(calls, 1);
    assert.equal(open.started(), false);
    const request = open();
    assert.equal(request, open());
    assert.equal(await request, 'module');
    assert.equal(await open(), 'module');
    assert.equal(calls, 2);
    assert.equal(retries, 2);
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
});
