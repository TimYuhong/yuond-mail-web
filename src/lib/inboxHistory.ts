export const HISTORY_SIZE = 30;

export interface InboxFilter {
  scope: 'all' | 'external' | 'vault';
  state: 'all' | 'unread' | 'read';
  accountId: number | null;
  q: string;
}

export const allMail: InboxFilter = { scope: 'all', state: 'all', accountId: null, q: '' };

export interface InboxItem {
  id: number;
  alias_id: number;
  account_id: number;
  address: string;
  is_vaulted: boolean;
  from: string;
  subject: string;
  received_at: string;
  archived_ms: number;
  archived_ns?: string;
  unread: boolean;
}

export interface HistoryPage {
  items: InboxItem[];
  next_cursor: string | null;
  first_cursor: string | null;
}

export const messageKey = (mail: InboxItem) => mail.alias_id + ':' + mail.id;

export function historyQuery(filter: InboxFilter, cursor: string | null, limit = HISTORY_SIZE, after?: string | null) {
  const params = new URLSearchParams({ limit: String(limit), scope: filter.scope, state: filter.state });
  if (cursor) params.set('cursor', cursor);
  if (after) params.set('after', after);
  if (filter.accountId !== null) params.set('account_id', String(filter.accountId));
  if (filter.q.trim()) params.set('q', filter.q.trim());
  return params.toString();
}

// Millisecond-only archives use the start of the millisecond. Skipping the
// nanosecond key when only one side has it creates cycles across old/new pages.
function archiveNanos(mail: InboxItem) {
  return mail.archived_ns === undefined ? BigInt(mail.archived_ms) * 1_000_000n : BigInt(mail.archived_ns);
}

export function newerThan(head: InboxItem | undefined, anchor: InboxItem | undefined) {
  if (!head || !anchor) return Boolean(head);
  if (head.archived_ms !== anchor.archived_ms) return head.archived_ms > anchor.archived_ms;
  if (head.archived_ns !== anchor.archived_ns) {
    const left = archiveNanos(head);
    const right = archiveNanos(anchor);
    if (left !== right) return left > right;
  }
  return head.id > anchor.id || (head.id === anchor.id && head.alias_id > anchor.alias_id);
}

export type MailDirection = -1 | 1;

export function adjacentCursors(cursors: (string | null)[], next: string | null, direction: MailDirection) {
  if (direction === -1) return cursors.length > 1 ? cursors.slice(0, -1) : null;
  return next && !cursors.includes(next) ? [...cursors, next] : null;
}

// Exclude overlapping rows after another tab deletes a letter or changes its
// read state. The same archive may have multiple recipients on the boundary.
export function boundaryMail(items: InboxItem[], pivot: InboxItem, direction: MailDirection) {
  if (direction === 1) return items.find(row => newerThan(pivot, row));
  for (let i = items.length - 1; i >= 0; i--) {
    if (newerThan(items[i], pivot)) return items[i];
  }
}

export type DeliveryIdentity = Pick<InboxItem, 'id' | 'alias_id' | 'account_id' | 'is_vaulted'>;

export function resumeMail(items: InboxItem[], saved?: DeliveryIdentity) {
  // A return to the route must never mark a new or re-flagged letter as read.
  if (!saved) return null;
  return items.find(item => !item.unread && item.id === saved.id && item.alias_id === saved.alias_id &&
    item.account_id === saved.account_id && item.is_vaulted === saved.is_vaulted) ?? null;
}

// Stop a stalled page read without cancelling the caller's navigation.
// A raced response can no longer replace a successful retry, even if the
// underlying fetch implementation ignores AbortSignal.
export async function readHistoryPage(
  signal: AbortSignal, load: (signal: AbortSignal) => Promise<HistoryPage>, timeoutMs = 12_000
): Promise<HistoryPage> {
  if (signal.aborted) throw signal.reason;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => {
    controller.abort(new DOMException('收件箱请求超时', 'TimeoutError'));
  }, timeoutMs);
  try {
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([stopped, load(controller.signal)]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const validCursor = (cursor: unknown) => typeof cursor === 'string' && cursor.length > 0;

// Fail closed on a misrouted or incomplete response. A shared message can
// legitimately occur once per recipient, never twice for the same alias.
export function parseHistory(raw: unknown, filter: InboxFilter, limit = HISTORY_SIZE): HistoryPage {
  const page = raw as HistoryPage;
  const error = new Error('收件列表数据异常');
  if (!Array.isArray(page?.items) || page.items.length > limit ||
      (page.items.length ? !validCursor(page.first_cursor) : page.first_cursor !== null) ||
      (page.next_cursor !== null && (!validCursor(page.next_cursor) || page.items.length !== limit))) throw error;
  const seen = new Set<string>();
  for (const [index, mail] of page.items.entries()) {
    if (!mail || !positive(mail.id) || !positive(mail.account_id) || !positive(mail.alias_id) ||
        !Number.isSafeInteger(mail.archived_ms) || typeof mail.address !== 'string' || !mail.address.trim() ||
        (mail.archived_ns !== undefined &&
          (typeof mail.archived_ns !== 'string' || !/^\d{1,20}$/.test(mail.archived_ns))) ||
        typeof mail.subject !== 'string' || typeof mail.from !== 'string' || typeof mail.received_at !== 'string' ||
        typeof mail.unread !== 'boolean' || typeof mail.is_vaulted !== 'boolean' ||
        (filter.accountId !== null && filter.accountId !== mail.account_id) ||
        (filter.scope !== 'all' && (filter.scope === 'vault') !== mail.is_vaulted) ||
        (filter.state !== 'all' && (filter.state === 'unread') !== mail.unread) ||
        (index && newerThan(mail, page.items[index - 1])) || seen.has(messageKey(mail))) throw error;
    seen.add(messageKey(mail));
  }
  return page;
}

// The root cursor pins the first visible message. Back, a read-state change
// or a drawer close must not silently consume newly delivered mail.
export function pinFirst(cursors: (string | null)[], page: HistoryPage) {
  return cursors[0] === null && page.first_cursor ? [page.first_cursor] : cursors;
}
