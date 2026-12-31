import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAliasItems } from '../src/lib/aliasReconcile.ts';
import { readMailWindow } from '../src/lib/mailWindow.ts';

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

const mailbox = 'mailbox@example.test';
const headers = Array.from({ length: 505 }, (_, i) => ({
  id: 505 - i, subject: 'Message ' + i, from: 'Studio', received_at: '', otp: '', content_state: '', unread: i % 2 === 0,
}));

function list(offset: number, limit: number) {
  return {
    alias_id: 77, address: mailbox, total_count: headers.length, max_message_id: headers[0].id,
    messages: headers.slice(offset, offset + limit),
    next_cursor: offset + limit < headers.length ? 'next-' + (offset + limit) : null,
  };
}

test('reconnect reads the loaded range in bounded chunks and keeps the head watermark', async () => {
  for (const [target, cap, expected] of [
    [100, 200, [100]], [201, 200, [200, 1]], [520, 200, [200, 200, 120]], [81, 35, [81, 46, 11]],
  ] as const) {
    const limits: number[] = [];
    const result = await readMailWindow(mailbox, target, new AbortController().signal, async ({ limit, cursor }) => {
      limits.push(limit);
      const page = list(cursor ? Number(cursor.slice(5)) : 0, Math.min(limit, cap));
      // A concurrent SSE push after the head must not become part of its watermark.
      if (cursor) { page.total_count++; page.max_message_id++; }
      return page;
    });
    assert.deepEqual(limits, expected);
    assert.deepEqual(result, list(0, target));
  }
});

test('a failed, aborted or mismatched reconnect tail cannot publish partial mail', async () => {
  for (const fault of ['error', 'aborted', 'alias', 'address', 'empty', 'duplicate', 'loop']) {
    const owner = new AbortController();
    let requests = 0;
    await assert.rejects(readMailWindow(mailbox, 480, owner.signal, async ({ cursor, limit }) => {
      requests++;
      if (!cursor) return list(0, limit);
      const page = list(200, limit);
      if (fault === 'aborted') owner.abort();
      if (fault === 'error') throw new Error('offline');
      if (fault === 'alias') page.alias_id++;
      if (fault === 'address') page.address = 'other@example.test';
      if (fault === 'empty') page.messages = [];
      if (fault === 'duplicate') page.messages[0] = headers[0];
      if (fault === 'loop') page.next_cursor = cursor;
      return page;
    }));
    assert.equal(requests, 2);
  }
});
