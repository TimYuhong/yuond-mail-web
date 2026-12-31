import { normalizeMailAddress } from './mailCache.ts';
import type { MailListItem, MailListResponse } from './types';

// /messages accepts up to 200 headers per request. Keep walking the server's
// opaque cursors if it returns smaller batches, never reuse an unchecked tail.
const MAX_BATCH = 200;

export async function readMailWindow(
  address: string,
  target: number,
  signal: AbortSignal,
  read: (options: { limit: number; cursor: string | null; signal: AbortSignal }) => Promise<MailListResponse>,
): Promise<MailListResponse> {
  const recipient = normalizeMailAddress(address);
  const cursors = new Set<string>();
  const seen = new Set<number>();
  const messages: MailListItem[] = [];
  let first: MailListResponse | undefined;
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
    const limit = Math.min(target - messages.length, MAX_BATCH);
    const page = await read({ limit, cursor, signal });
    signal.throwIfAborted();
    if (typeof page.address !== 'string' || normalizeMailAddress(page.address) !== recipient ||
        !Number.isSafeInteger(page.alias_id) || page.alias_id <= 0 ||
        (first && page.alias_id !== first.alias_id)) {
      throw new Error('邮件列表与目标邮箱不匹配，请重试');
    }
    first ??= page;
    if (page.next_cursor === undefined) throw new Error('邮件分页数据异常');
    cursor = page.next_cursor;
    if (!Array.isArray(page.messages) || page.messages.length > limit ||
        (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor) || !page.messages.length))) {
      throw new Error('邮件分页数据异常');
    }
    if (cursor) cursors.add(cursor);
    for (const item of page.messages) {
      if (!Number.isSafeInteger(item.id) || item.id <= 0 || seen.has(item.id)) {
        throw new Error('邮件分页数据异常');
      }
      seen.add(item.id);
      messages.push(item);
    }
  } while (cursor && messages.length < target);

  // Keep totals and the high-water mark from the head, so a simultaneous
  // push between batches is merged against the correct version of the list.
  return { ...first, messages, next_cursor: cursor };
}
