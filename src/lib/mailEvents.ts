import { normalizeMailAddress } from './mailCache';
import type { MailListItem, MailListResponse } from './types';

export const MAIL_FRESH_MS = 5 * 60_000;

export function parseServerTimestampMs(raw: string): number {
  if (typeof raw !== 'string') return NaN;
  const trimmed = raw.trim();
  if (!trimmed) return NaN;
  const iso = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const hasTz = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(iso);
  return Date.parse(hasTz ? iso : `${iso}+08:00`);
}

export type MailboxNewMailPayload =
  | { kind: 'message'; message: MailListItem }
  | { kind: 'addresses'; addresses: string[] }
  | { kind: 'unknown' };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function hasServerPreviewSupport(res: MailListResponse): boolean {
  return Object.prototype.hasOwnProperty.call(res, 'next_cursor');
}

export function parseMailListItem(raw: unknown): MailListItem | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = raw.id;
  const id =
    typeof rawId === 'number'
      ? rawId
      : typeof rawId === 'string' && rawId.trim()
        ? Number(rawId)
        : NaN;
  if (!Number.isInteger(id) || id <= 0) return null;

  return {
    id,
    subject: typeof raw.subject === 'string' ? raw.subject : '',
    from: typeof raw.from === 'string' ? raw.from : '',
    received_at: typeof raw.received_at === 'string' ? raw.received_at : '',
    otp: typeof raw.otp === 'string' ? raw.otp : '',
    content_state: typeof raw.content_state === 'string' ? raw.content_state : '',
    unread: typeof raw.unread === 'boolean' ? raw.unread : true,
  };
}

export function parseMailboxNewMailEvent(rawData: string): MailboxNewMailPayload {
  try {
    const parsed: unknown = JSON.parse(rawData);
    if (!isPlainRecord(parsed)) return { kind: 'unknown' };

    if ('message' in parsed && parsed.message !== undefined) {
      const message = parseMailListItem(parsed.message);
      if (message) {
        return { kind: 'message', message };
      }
    }

    if (Array.isArray(parsed.addresses)) {
      const addresses = parsed.addresses.filter(
        (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
      );
      return { kind: 'addresses', addresses };
    }

    return { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

export function matchesMailboxAddress(addresses: string[], targetAddress: string): boolean {
  if (addresses.length === 0) return true;
  const target = normalizeMailAddress(targetAddress);
  if (!target) return false;
  return addresses.some((addr) => normalizeMailAddress(addr) === target);
}

export function upsertMailMessage(
  list: MailListItem[],
  incoming: MailListItem
): { items: MailListItem[]; inserted: boolean } {
  const existingIndex = list.findIndex((item) => item.id === incoming.id);
  if (existingIndex >= 0) {
    const next = list.slice();
    next[existingIndex] = incoming;
    return { items: next, inserted: false };
  }
  return { items: [incoming, ...list], inserted: true };
}

export function appendMailPage(
  existing: MailListItem[],
  nextPage: MailListItem[]
): MailListItem[] {
  if (nextPage.length === 0) return existing;
  const seen = new Set(existing.map((item) => item.id));
  const appended: MailListItem[] = [];
  for (const item of nextPage) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      appended.push(item);
    }
  }
  return appended.length > 0 ? [...existing, ...appended] : existing;
}

export function mergePageOneWithLivePushes(
  pageOne: MailListItem[],
  pageMaxMessageId: number,
  livePushes: MailListItem[],
  deletedIds: ReadonlySet<number>
): { items: MailListItem[]; extraCount: number } {
  const base = deletedIds.size > 0
    ? pageOne.filter((item) => !deletedIds.has(item.id))
    : pageOne.slice();

  if (livePushes.length === 0) {
    return { items: base, extraCount: 0 };
  }

  const seen = new Set(base.map((item) => item.id));
  const extras: MailListItem[] = [];
  for (let i = livePushes.length - 1; i >= 0; i -= 1) {
    const pushed = livePushes[i];
    if (pushed.id <= pageMaxMessageId || deletedIds.has(pushed.id) || seen.has(pushed.id)) {
      continue;
    }
    seen.add(pushed.id);
    extras.push(pushed);
  }

  if (extras.length === 0) {
    return { items: base, extraCount: 0 };
  }
  return { items: [...extras, ...base], extraCount: extras.length };
}
