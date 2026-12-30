import type { AliasDateGroup } from './format';

export interface DirectoryState {
  open: Set<string>;
  visible: Record<string, number>;
}

// Reuse the already sorted date buckets. Filtering must not parse timestamps,
// format a time zone or reorder the original export/selection list.
export function matchingDates(groups: AliasDateGroup[], matches: ReadonlySet<number>) {
  const result: AliasDateGroup[] = [];
  for (const group of groups) {
    const items = group.items.filter(item => matches.has(item.id));
    if (items.length) result.push(items.length === group.items.length ? group : { ...group, items });
  }
  return result;
}

// A mailbox may have been deleted or moved to the vault during a search.
// Preserve a deliberate "collapse all", but reopen the newest group if all
// previously open dates disappeared. Store no addresses or message content.
export function restoreDates(groups: AliasDateGroup[], saved: DirectoryState): DirectoryState {
  const open = new Set<string>();
  const visible: Record<string, number> = {};
  for (const { key, items } of groups) {
    if (!saved.open.has(key)) continue;
    open.add(key);
    if (saved.visible[key]) visible[key] = Math.min(items.length, saved.visible[key]);
  }
  if (saved.open.size && !open.size && groups.length) open.add(groups[0].key);
  return { open, visible };
}
