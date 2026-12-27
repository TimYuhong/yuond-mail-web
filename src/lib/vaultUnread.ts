import type { VaultItem } from './types';

export interface VaultUnread {
  totalVaultCount: number;
  mails: number;
  mailboxes: number;
  byAccount: Record<number, number>;
  byAlias: Record<number, number>;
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
