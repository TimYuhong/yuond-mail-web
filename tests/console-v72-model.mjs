// Finite executable specification. Compare the implementation's algorithms
// with independent oracles and require known-bad variants to fail.
import assert from 'node:assert/strict';
import test from 'node:test';

const range = n => Array.from({ length: n }, (_, i) => i);
const has = (bits, k) => (bits & (1 << k)) !== 0;
const pairs = range(4).map(k => ({ k, alias: k >> 1, id: k % 2 }));

test('delivery projection counts only live exact pairs and excludes vaulted aliases', t => {
  let cases = 0, byMessage = 0, subtractAll = 0, duplicate = 0;
  for (const live of range(16)) for (const read of range(16)) for (const vault of range(4)) {
    const visible = pairs.filter(p => has(live, p.k));
    const marks = pairs.filter(p => has(read, p.k));
    const archiveCount = new Set(visible.map(p => p.id)).size;
    assert.equal(archiveCount, Number(!!(live & 5)) + Number(!!(live & 10)));
    if (archiveCount !== visible.length) duplicate++;
    for (const a of [0, 1]) {
      const rows = visible.filter(p => p.alias === a && !has(vault, a));
      const expected = rows.filter(p => !has(read, p.k)).length;
      const keys = [2 * a, 2 * a + 1];
      const total = keys.filter(k => has(live, k)).length;
      const matched = keys.filter(k => has(live & read, k)).length;
      const summary = total && !has(vault, a) ? { total, unread: total - matched } : null;
      assert.equal(summary?.total ?? 0, rows.length);
      assert.equal(summary?.unread ?? 0, expected);
      if (rows.some(p => !has(read, p.k) && marks.some(m => m.id === p.id))) byMessage++;
      if (rows.length && total - marks.filter(p => p.alias === a).length !== expected) subtractAll++;
    }
    cases++;
  }
  assert.ok(byMessage && subtractAll && duplicate);
  t.diagnostic(JSON.stringify({ cases, byMessage, subtractAll, duplicate }));
});

// All merges of two serialized aggregate requests and three independent
// commits. A gate serializes readers, never the PostgreSQL or SQLite writer.
function* schedules(steps = 10, writes = ['P', 'R', 'V'], trace = '') {
  if (!steps && !writes.length) { yield trace; return; }
  if (steps) yield* schedules(steps - 1, writes, trace + '.');
  for (const x of writes) yield* schedules(steps, writes.filter(w => w !== x), trace + x);
}
const project = (live, read, vault) => !live || vault ? 'absent' : read ? 'read' : 'unread';

function replay(initial, trace, variant) {
  let live = has(initial, 0), read = has(initial, 1), vault = has(initial, 2);
  let pg = 0, sqlite = 0, slot = 0, versionPG, versionSQLite, seenLive, value, cached;
  let observed = new Set(), mixed = false, hits = 0;
  const truth = () => project(live, read, vault);
  const hit = () => cached && cached.pg === versionPG &&
    (variant === 'ignoreSQLite' || cached.sqlite === versionSQLite);
  // Last read after writers stop. A stale cache must now be rejected.
  for (const op of trace + '.....') {
    if (op !== '.') {
      if (op === 'P') { live = !live; pg++; }
      if (op === 'R') { read = !read; sqlite++; }
      if (op === 'V') { vault = !vault; sqlite++; }
      observed.add(truth());
      continue;
    }
    switch (slot++ % 5) {
      case 0: observed = new Set([truth()]); versionPG = pg; break;
      case 1: versionSQLite = sqlite; if (hit()) hits++; break;
      case 2: seenLive = live; break;
      case 3: value = hit() ? cached.value : project(seenLive, read, vault); break;
      case 4:
        if (!hit()) {
          cached = variant === 'stampAfter' ? { pg, sqlite, value } :
            { pg: versionPG, sqlite: versionSQLite, value };
        }
        if (!observed.has(value)) mixed = true;
        // Stable calls (including the last one) must agree with the live model.
        if (versionPG === pg && versionSQLite === sqlite && value !== truth()) return { failed: true };
        break;
    }
  }
  return { failed: value !== truth(), mixed, hits };
}

test('aggregate versions invalidate after writes, without assuming cross-store atomicity', t => {
  let cases = 0, hits = 0, mixed = 0;
  const witnesses = {};
  for (const trace of schedules()) for (const initial of range(8)) {
    const result = replay(initial, trace, 'before');
    assert.ok(!result.failed, JSON.stringify({ initial, trace }));
    hits += result.hits;
    if (result.mixed) { mixed++; witnesses.mixed ??= { initial, trace }; }
    for (const variant of ['stampAfter', 'ignoreSQLite']) {
      if (!witnesses[variant] && replay(initial, trace, variant).failed) witnesses[variant] = { initial, trace };
    }
    cases++;
  }
  assert.ok(hits && mixed && witnesses.stampAfter && witnesses.ignoreSQLite);
  assert.equal(cases, 13728);
  t.diagnostic(JSON.stringify({ cases, hits, mixed, witnesses }));
});

// A single writer resolves address -> current alias. A captured alias ID
// prevents a delivery from being redirected between lookup and POST /read.
function open(s, guard) {
  if (!s.auth || !s.owner) return { bits: s.bits, success: false };
  if (s.mode === 'preview') return { bits: s.bits, success: s.render };
  if (!s.current || s.transport === 'reject' || (guard && s.owner !== s.current))
    return { bits: s.bits, success: false };
  return { bits: s.bits | (1 << (s.current - 1)), success: s.transport === 'ack' && s.render };
}

test('preview is read-only, open is scoped, a failed response can follow a commit', t => {
  let cases = 0, reassigned = 0, ackLost = 0;
  for (const auth of [true, false]) for (const bits of range(4))
    for (const owner of range(3)) for (const current of range(3))
      for (const mode of ['preview', 'detail', 'html']) for (const render of [true, false])
        for (const transport of ['reject', 'ack', 'lostAfterCommit']) {
          const state = { auth, bits, owner, current, mode, render, transport };
          const result = open(state, true);
          const eligible = auth && owner !== 0 && mode !== 'preview' && current === owner;
          if (!eligible || transport === 'reject') assert.equal(result.bits, bits);
          if (mode !== 'preview' && result.success) assert.ok(eligible && render && transport === 'ack');
          for (const recipient of [1, 2]) {
            if (recipient !== owner) assert.equal(has(result.bits, recipient - 1), has(bits, recipient - 1));
          }
          if (eligible && transport === 'ack' && render) {
            assert.ok(result.success && has(result.bits, owner - 1));
            assert.deepEqual(open({ ...state, bits: result.bits }, true), result);
          }
          if (transport === 'lostAfterCommit' && !result.success && result.bits !== bits) ackLost++;
          if (current !== owner && open(state, false).bits !== bits) reassigned++;
          cases++;
        }
  assert.ok(ackLost && reassigned);
  t.diagnostic(JSON.stringify({ cases, reassigned, ackLost }));
});

test('UTC+8 day and rolling hour windows agree with independent calendar boundaries', t => {
  const H = 3600000, offset = 8 * H;
  let cases = 0;
  for (const day of [Date.UTC(2025, 11, 31, 16), Date.UTC(2024, 1, 28, 16)])
    for (const hour of range(24)) for (const index of range(171)) for (const shift of [-1, 0, 1]) {
      const now = day + hour * H + 1;
      const ts = day + (index - 145) * H + shift;
      const h = Math.floor(now / H);
      const first = h - (h + 8) % 24 - 144;
      const bucket = Math.floor((ts - first * H) / H);
      const daily = bucket < 0 || ts > now ? null : Math.floor(bucket / 24);
      const hourly = ts > now || bucket < h - 23 - first ? null : bucket + first - h + 23;
      const calendar = new Date(now + offset);
      calendar.setUTCHours(0, 0, 0, 0);
      calendar.setUTCDate(calendar.getUTCDate() - 6);
      let expectedDay = null, expectedHour = null;
      for (const i of range(7)) {
        const next = calendar.getTime() + 24 * H;
        if (ts <= now && calendar.getTime() <= ts + offset && ts + offset < next) expectedDay = i;
        calendar.setTime(next);
      }
      const end = new Date(now); end.setUTCMinutes(0, 0, 0);
      const age = (end.getTime() - new Date(ts).setUTCMinutes(0, 0, 0)) / H;
      if (ts <= now && age < 24) expectedHour = 23 - age;
      assert.equal(daily, expectedDay);
      assert.equal(hourly, expectedHour);
      cases++;
    }
  t.diagnostic(JSON.stringify({ cases }));
});

// A single mailbox uses the strict (internal_date,id) cursor. Generate all
// placements of four distinct IDs into absent, earlier, tied and later buckets.
test('fixed mailbox pages are a partition even when dates tie', t => {
  let cases = 0, lostWithDateOnly = 0;
  for (const state of range(4 ** 4)) for (const limit of [1, 2, 3, 4]) {
    const rows = range(4).map(i => ({ id: i + 1, date: (state >> (i * 2)) & 3 })).filter(m => m.date);
    const reference = [];
    for (const day of [3, 2, 1]) for (const id of [4, 3, 2, 1])
      if (rows.some(r => r.date === day && r.id === id)) reference.push(id);
    function scan(ties) {
      let last;
      const ids = [];
      for (let page = 0; page <= 4; page++) {
        const batch = rows.filter(r => !last || r.date < last.date || (ties && r.date === last.date && r.id < last.id))
          .sort((a, b) => b.date - a.date || b.id - a.id).slice(0, limit + 1);
        ids.push(...batch.slice(0, limit).map(r => r.id));
        if (batch.length <= limit) return ids;
        last = batch[limit - 1];
      }
      assert.fail('cursor failed to advance');
    }
    assert.deepEqual(scan(true), reference);
    if (scan(false).length !== reference.length) lostWithDateOnly++;
    cases++;
  }
  assert.ok(lostWithDateOnly);
  t.diagnostic(JSON.stringify({ cases, lostWithDateOnly }));
});
