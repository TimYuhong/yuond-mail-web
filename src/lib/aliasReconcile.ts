import type { AliasItem } from './types';

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (!sameValue(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

export function isSameAliasItem(a: AliasItem, b: AliasItem): boolean {
  if (a === b) return true;
  return sameValue(a, b);
}

// Keep unchanged row objects stable so memoized rows skip push-driven refreshes.
export function reconcileAliasItems(prev: AliasItem[], next: AliasItem[]): AliasItem[] {
  if (prev === next) return prev;
  if (prev.length === 0) return next.length === 0 ? prev : [...next];
  if (next.length === 0) return [];
  const prevById = new Map<number, AliasItem>();
  for (const item of prev) prevById.set(item.id, item);
  let unchanged = prev.length === next.length;
  const merged = new Array<AliasItem>(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const incoming = next[i];
    const previous = prevById.get(incoming.id);
    const item = previous && isSameAliasItem(previous, incoming) ? previous : incoming;
    merged[i] = item;
    if (unchanged && prev[i] !== item) unchanged = false;
  }
  return unchanged ? prev : merged;
}
