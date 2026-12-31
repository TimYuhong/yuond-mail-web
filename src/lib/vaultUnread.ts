import type { VaultItem } from './types';

export interface VaultUnread {
  totalVaultCount: number;
  mails: number;
  mailboxes: number;
  byAccount: Record<number, number>;
  byAlias: Record<number, number>;
}

function sameCounts(a: Record<number, number>, b: Record<number, number>) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => a[+key] === b[+key]);
}

// The directory and arrival tracker can publish the same response. Skip
// redundant renders, but never infer equality from the badge total alone.
export function sameVaultUnread(a: VaultUnread | null, b: VaultUnread | null) {
  return a === b || (!!a && !!b && a.totalVaultCount === b.totalVaultCount &&
    a.mails === b.mails && a.mailboxes === b.mailboxes &&
    sameCounts(a.byAlias, b.byAlias) && sameCounts(a.byAccount, b.byAccount));
}

// Only a complete, authenticated list can distinguish a membership change
// from another delivery to the same vault. Never retain message contents.
export function createVaultScope() {
  let previous: Map<number, string> | undefined;
  return (items: readonly VaultItem[] | null, invalidated = false) => {
    if (!items) {
      previous = undefined;
      return true;
    }
    const next = new Map<number, string>();
    for (const item of items) {
      const address = typeof item.address === 'string' ? item.address.trim().toLowerCase() : '';
      const owner = item.account_id + ':' + address;
      if (!/^[^\s@]+@[^\s@]+$/.test(address) ||
          (next.has(item.alias_id) && next.get(item.alias_id) !== owner)) {
        previous = undefined;
        return true;
      }
      next.set(item.alias_id, owner);
    }
    const prior = previous;
    previous = next;
    if (!prior) return invalidated;
    if (prior.size !== next.size) return true;
    for (const [alias, owner] of next) if (prior.get(alias) !== owner) return true;
    return false;
  };
}

export function summarizeVaultUnread(
  items: readonly VaultItem[],
  totalVaultCount?: number
): VaultUnread | null {
  if (!Array.isArray(items)) return null;
  const summary: VaultUnread = { totalVaultCount: 0, mails: 0, mailboxes: 0, byAccount: {}, byAlias: {} };
  const owners = new Map<number, number>();
  for (const item of items) {
    if (!Number.isSafeInteger(item?.alias_id) || item.alias_id <= 0) return null;
    const { alias_id, account_id, unread } = item;
    if (!Number.isSafeInteger(unread) || unread < 0 ||
        !Number.isSafeInteger(account_id) || account_id <= 0) return null;
    if (owners.has(alias_id)) {
      if (owners.get(alias_id) !== account_id || summary.byAlias[alias_id] !== unread) return null;
      continue;
    }
    owners.set(alias_id, account_id);
    summary.byAlias[alias_id] = unread;
    summary.mails += unread;
    if (!Number.isSafeInteger(summary.mails)) return null;
    if (unread > 0) summary.mailboxes++;
    summary.byAccount[account_id] = (summary.byAccount[account_id] ?? 0) + unread;
  }
  summary.totalVaultCount = owners.size;
  if (totalVaultCount !== undefined && totalVaultCount !== owners.size) return null;
  return summary;
}
