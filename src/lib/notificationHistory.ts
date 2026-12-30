import type { ArrivalRecord, RecentCode } from './recentCodes';

interface Entry {
  id: string;
  archivedMs: number;
  messageId: number;
  expiresAt: number;
}

// A snapshot can fill an earlier gap after a later delivery was already
// announced (late MIME read, concurrent commits, or two aliases of one mail).
// Remember only delivery keys and archive times, never plaintext or addresses.
export function createArrivalWindow() {
  const seen = new Map<string, number>();
  let initial: number | undefined;
  let evictedThrough = 0;
  return <T extends Entry>(rows: readonly T[], announce: boolean, now: number) => {
    const first = initial === undefined;
    initial ??= rows[0]?.archivedMs ?? 0;
    let newest: T | undefined;
    let count = 0;
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.set(row.id, row.archivedMs);
      if ((first && !announce) || row.expiresAt <= now ||
          row.archivedMs < initial || row.archivedMs <= evictedThrough) continue;
      newest ??= row;
      count++;
    }
    while (seen.size > 512) {
      const [key, stamp] = seen.entries().next().value!;
      evictedThrough = Math.max(evictedThrough, stamp);
      seen.delete(key);
    }
    // On a raced first handshake the existing history is not a new burst.
    return { newest, count: first && newest ? 1 : count };
  };
}

// Spend the display budget only while visible, but never extend the absolute
// lifetime of a notification. Hover / copy / expansion still pause the owner.
export function watchArrival(
  page: EventTarget & { hidden: boolean }, remaining: number, expiresAt: number, dismiss: () => void,
  clock = () => performance.now(),
) {
  let started: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pause = () => {
    clearTimeout(timer);
    if (started !== undefined) remaining = Math.max(0, remaining - (clock() - started));
    started = undefined;
  };
  const sync = () => {
    pause();
    if (page.hidden) return;
    const delay = Math.min(remaining, expiresAt - Date.now());
    if (delay <= 0) return dismiss();
    started = clock();
    timer = setTimeout(dismiss, delay);
  };
  page.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    page.removeEventListener('visibilitychange', sync);
    pause();
    return remaining;
  };
}

// Snapshot records are flat. Include redactions and key removals in equality.
export function sameRecord<T extends object>(a: T, b: T): boolean {
  if (a === b) return true;
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && a[key] === b[key]);
}

export function mergeNotificationHistory<T extends Entry>(
  previous: T[], incoming: T[], partial: boolean, now: number,
): T[] {
  const missing = new Map(previous.map(item => [item.id, item]));
  const result = incoming.map(item => {
    const old = missing.get(item.id);
    missing.delete(item.id);
    return old && sameRecord(old, item) ? old : item;
  });
  // A full snapshot removes missing accessible-window entries. Partial
  // snapshots cannot infer removals. Keep the older redacted history in both.
  for (const item of missing.values()) {
    if (partial || item.expiresAt <= now) result.push(item);
  }
  result.sort((a, b) => b.archivedMs - a.archivedMs || b.messageId - a.messageId);
  if (result.length > 50) result.length = 50;
  return result.length === previous.length && result.every((item, i) => item === previous[i])
    ? previous : result;
}

type ArrivalHead = Pick<ArrivalRecord, 'id' | 'address' | 'messageId' | 'sender' | 'subject' | 'isVaulted' | 'expiresAt'>
  & { codeId?: string };

export type MailArrival = ArrivalHead & { count: number; queued?: ArrivalHead };

function head(row: ArrivalRecord): ArrivalHead {
  // The queue may outlive the code. Never copy its plaintext into alert state.
  return {
    id: row.id, address: row.address, isVaulted: row.isVaulted, messageId: row.messageId,
    sender: row.sender, subject: row.subject, codeId: row.otp ? row.id : undefined,
    expiresAt: row.expiresAt,
  };
}

// A burst occupies a single slot. Keep only the latest waiting target while
// a user is reading, hovering, or verifying a code in the current one.
export function advanceArrival(
  current: MailArrival | null, rows: ArrivalRecord[], newest?: ArrivalRecord,
  options?: { partial?: boolean; freezeArrival?: boolean; count?: number },
): MailArrival | null {
  if (!current && (!newest || options?.freezeArrival)) return null;
  const count = (current?.count ?? 0) + (newest ? options?.count ?? 1 : 0);
  const deferred = current?.queued && rows.find(row => row.id === current.queued?.id);
  const waiting = newest ?? deferred;
  const pinned = current && rows.find(row => row.id === current.id);
  if (current && options?.freezeArrival && (pinned || waiting || options.partial)) {
    const queued = waiting ? head(waiting) : options.partial ? current.queued : undefined;
    if (!newest && !pinned && queued === current.queued) return current;
    const next = { ...(pinned ? head(pinned) : current), count, queued };
    if (queued && current.queued && sameRecord(queued, current.queued)) next.queued = current.queued;
    return sameRecord(current, next) ? current : next;
  }
  const row = waiting ?? pinned;
  if (!row) return options?.partial ? current : null;
  const next = { ...head(row), count };
  return current && sameRecord(current, next) ? current : next;
}

export function resumeArrival(current: MailArrival | null, now: number): MailArrival | null {
  if (!current?.queued) return current;
  const { queued, ...visible } = current;
  return queued.expiresAt > now ? { ...queued, count: current.count } : visible;
}

export type ArrivalGroup = { ids: string[]; notice?: boolean };

// Freeze only IDs on expand. Redactions, revocations and expired codes must
// still take effect immediately, without moving the rest of the list.
export function arrivalGroups(items: readonly { id: string }[], codes: readonly RecentCode[]): ArrivalGroup[] {
  const grouped = new Map<string, ArrivalGroup>();
  const byId = new Map(codes.map(code => [code.id, code]));
  const ordered = new Set([...items.slice(0, 5).map(row => row.id), ...byId.keys()]);
  for (const id of ordered) {
    const code = byId.get(id);
    const key = code && code.platform !== '新邮件' ? code.aliasId + ':' + code.platform : id;
    const group = grouped.get(key);
    if (group) group.ids.push(id);
    else grouped.set(key, { ids: [id], notice: !code });
  }
  return [...grouped.values()];
}
