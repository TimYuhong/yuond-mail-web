import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createReader, type Page } from '../mail-reader/reader.ts';
import { startPublicSync } from '../mail-reader/publicSync.ts';

class Stream extends EventTarget {
  readyState = 0;
  close() { this.readyState = 2; }
  emit(name: string, id?: number) {
    if (name === 'ready') this.readyState = 1;
    this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify({ message: { id } }) }));
  }
}
const snapshot = (...ids: number[]) => Response.json({
  address: 'reader@example.test', messages: ids.map(id => ({ id })),
});
function fixture(t: TestContext, reply: (n: number) => Response | Promise<Response>) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const streams: Stream[] = [];
  const reads: { signal: AbortSignal; limit: number }[] = [];
  const states: number[][] = [];
  const state = { revoked: 0, live: false, error: false, online: false };
  const resets: boolean[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    reads.push({ signal: init.signal!, limit: Number(new URL(url, 'https://example.test').searchParams.get('limit')) });
    return reply(reads.length);
  });
  const reader = createReader({ base: '/html/example1', token: '' }, () => state.revoked++);
  t.after(() => reader.dispose());
  let current: Page | undefined;
  const refresh = startPublicSync(reader, {
    current: () => current,
    publish(page, _append, reset) {
      current = page;
      states.push(page.messages.map(m => m.id));
      resets.push(reset);
    },
    live(v) { state.live = v; }, error(v) { state.error = v; }, busy() {},
  }, {
    window, document, online: () => state.online,
    connect() { const stream = new Stream(); streams.push(stream); return stream; },
  });
  return {
    state, reads, states, streams, reader, refresh, resets,
    tick: async (ms: number) => { t.mock.timers.tick(ms); await settle(); },
    network(online: boolean) {
      state.online = online;
      window.dispatchEvent(new Event(online ? 'online' : 'offline'));
    },
    hide(hidden: boolean) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

test('ready before a delayed first response closes the subscription gap once and then stays idle', async t => {
  const first = Promise.withResolvers<Response>();
  const f = fixture(t, n => n === 1 ? first.promise : snapshot(2, 1));
  const [stream] = f.streams;
  stream.emit('ready');
  assert.equal(f.reads.length, 1);
  first.resolve(snapshot(1));
  await settle();
  await f.tick(100);
  assert.deepEqual(f.states.at(-1), [2, 1]);
  for (let i = 0; i < 1000; i++) {
    stream.emit('ready');
    stream.emit('new_mail', 2);
  }
  await f.tick(60_000);
  assert.equal(f.reads.length, 2);
});

test('an offline event closes a seemingly healthy stream and only its replacement can revoke', async t => {
  const blocked = Promise.withResolvers<Response>();
  const f = fixture(t, n => n === 2 ? blocked.promise : snapshot(n));
  const old = f.streams[0];
  old.emit('ready');
  await settle();
  await f.tick(100);
  f.network(false);
  assert.equal(old.readyState, 2);
  assert.ok(f.reads[1].signal.aborted);
  f.hide(true);
  f.hide(false);
  await f.tick(60_000);
  assert.equal(f.streams.length, 1);
  assert.equal(f.reads.length, 2);
  f.network(true);
  f.network(true);
  assert.equal(f.streams.length, 2);
  f.streams[1].emit('ready');
  await f.tick(500);
  blocked.resolve(snapshot(2));
  old.emit('revoked');
  await settle();
  assert.equal(f.state.revoked, 0);
  assert.deepEqual(f.states, [[1], [3]]);
  f.hide(true);
  f.streams[1].emit('revoked');
  assert.equal(f.streams[1].readyState, 2);
  assert.equal(f.state.revoked, 1);
  f.hide(false);
  await f.tick(60_000);
  assert.equal(f.reads.length, 3);
});

test('background bursts coalesce on visibility; a stale read cannot restore a deleted message', async t => {
  const delayed = Promise.withResolvers<Response>();
  const f = fixture(t, n => n === 2 ? delayed.promise : snapshot(n));
  const stream = f.streams[0];
  stream.emit('ready');
  await settle();
  await f.tick(100);
  f.hide(true);
  for (let i = 0; i < 1000; i++) stream.emit('mailbox_changed');
  delayed.resolve(snapshot(1, 2));
  await settle();
  await f.tick(60_000);
  assert.deepEqual(f.states, [[1]]);
  f.hide(false);
  await f.tick(100);
  assert.deepEqual(f.states, [[1], [3]]);
  assert.equal(f.reads.length, 3);
});

test('only CLOSED requires a fresh connection; repeated errors and disposal never multiply timers', async t => {
  const f = fixture(t, () => snapshot(1));
  const stream = f.streams[0];
  stream.emit('ready');
  await settle();
  stream.readyState = 0;
  stream.emit('error');
  await f.tick(6000);
  assert.equal(f.streams.length, 1);
  stream.close();
  for (let i = 0; i < 1000; i++) stream.emit('error');
  await f.tick(5000);
  assert.equal(f.streams.length, 2);
  f.streams[1].close();
  f.streams[1].emit('error');
  f.reader.dispose();
  await f.tick(60_000);
  assert.equal(f.streams.length, 2);
});

test('stalled list reads time out, transient failures retry and a late response cannot publish', async t => {
  const delayed = Promise.withResolvers<Response>();
  const f = fixture(t, n => n === 2 ? delayed.promise : n === 3 ? new Response(null, { status: 503 }) : snapshot(n));
  f.streams[0].emit('ready');
  await settle();
  await f.tick(100);
  await f.tick(12_000);
  assert.ok(f.reads[1].signal.aborted);
  assert.equal(f.state.error, true);
  await f.tick(1000);
  await f.tick(2000);
  delayed.resolve(snapshot(2));
  await f.tick(60_000);
  assert.equal(f.state.error, false);
  assert.deepEqual(f.states, [[1], [4]]);
});

test('an authorization failure cancels pending work even before React unmounts', async t => {
  const f = fixture(t, () => new Response(null, { status: 403 }));
  f.streams[0].emit('ready');
  await settle();
  assert.equal(f.state.revoked, 1);
  assert.equal(f.streams[0].readyState, 2);
  f.network(false);
  f.network(true);
  await f.refresh();
  await f.tick(60_000);
  assert.equal(f.reads.length, 1);
  assert.equal(f.states.length, 0);
});

test('a native reconnect rechecks the loaded tail after a successful disconnected read', async t => {
  const ids = Array.from({ length: 36 }, (_, i) => 36 - i);
  const f = fixture(t, n => snapshot(...(n < 4 ? ids : ids.slice(0, -1))));
  const [stream] = f.streams;
  stream.emit('ready');
  await settle();
  await f.tick(100);
  stream.readyState = 0;
  stream.emit('error');
  await f.tick(500);
  stream.emit('ready');
  await f.tick(500);
  assert.deepEqual(f.resets, [false, false, true, true]);
  assert.equal(f.reads.at(-1)?.limit, ids.length);
  assert.deepEqual(f.states.at(-1), ids.slice(0, -1));
});

test('a detail timeout releases the shared cache entry and revocation aborts an in-flight retry', async t => {
  const f = fixture(t, n => n < 3 ? snapshot(1) : new Promise<Response>(() => {}));
  const [stream] = f.streams;
  stream.emit('ready');
  await settle();
  await f.tick(100);
  const detail = () => f.reader.detail('reader@example.test', 1, new AbortController().signal);
  const slow = assert.rejects(detail(), { name: 'TimeoutError' });
  await settle();
  await f.tick(12_000);
  await slow;
  assert.equal(f.reads[2].signal.aborted, true);
  const cancelled = assert.rejects(detail(), { name: 'AbortError' });
  await settle();
  stream.emit('revoked');
  await cancelled;
  assert.equal(f.reads[3].signal.aborted, true);
  assert.equal(f.state.revoked, 1);
});

test('isolated inserts revalidate immediately and a burst has only one trailing read', async t => {
  const f = fixture(t, n => snapshot(n));
  await settle();
  const stream = f.streams[0];
  stream.emit('ready');
  await f.tick(100);
  stream.emit('new_mail',3);
  await f.tick(0);
  assert.equal(f.reads.length,3);
  for (let i=0;i<1000;i++) stream.emit('new_mail',4);
  await f.tick(149);
  assert.equal(f.reads.length,3);
  await f.tick(1);
  assert.equal(f.reads.length,4);
  await f.tick(60000);
  assert.equal(f.reads.length,4);
});
