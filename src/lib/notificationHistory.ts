interface Entry {
  id: string;
  archivedMs: number;
  messageId: number;
  expiresAt: number;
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
