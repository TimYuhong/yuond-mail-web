import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAliasItems } from '../src/lib/aliasReconcile.ts';

test('one vault update keeps 999 other row identities and the previous snapshot intact', () => {
  const rows = Array.from({ length: 1000 }, (_, id) => ({
    id, alias_id: id + 3000, address: `row-${id}@mail.example`, unread: 0, note: '',
  }));
  assert.equal(reconcileAliasItems(rows, structuredClone(rows)), rows);
  const incoming = structuredClone(rows);
  incoming[404].unread = 1;
  const result = reconcileAliasItems(rows, incoming);
  assert.equal(result.filter((row, index) => row === rows[index]).length, 999);
  assert.equal(rows[404].unread, 0);
  assert.equal(result[404].unread, 1);
});

test('refreshes respect order, deletions, replacements and changes to copy targets', () => {
  const a = { id: 7, alias_id: 23, short_otp_url: '/json/one' };
  const b = { id: 8, alias_id: 24, short_otp_url: '/json/two' };
  const moved = reconcileAliasItems([a, b], [{ ...b }, { ...a }]);
  assert.equal(moved[0], b);
  assert.equal(moved[1], a);
  const renewed = { ...a, short_otp_url: '/json/new' };
  const updated = reconcileAliasItems(moved, [renewed]);
  assert.equal(updated.length, 1);
  assert.equal(updated[0], renewed);
  const replaced = { ...renewed, alias_id: 34 };
  assert.equal(reconcileAliasItems(updated, [replaced])[0], replaced);
});
