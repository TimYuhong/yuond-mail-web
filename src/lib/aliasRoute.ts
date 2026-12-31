import type { AliasFilter as QuickFilter } from './types';

export const ALIAS_PAGE_SIZE = 30;
const QUICK_FILTERS: readonly QuickFilter[] = ['all', 'unread', 'custom', 'icloud'];

export function parseAliasSearchParams(params: URLSearchParams) {
  const rawAccount = params.get('account') || '';
  const accountNum = /^\d+$/.test(rawAccount) ? Number(rawAccount) : NaN;
  const rawFilter = params.get('filter') || '';
  const rawPage = params.get('page') || '';
  const pageNum = /^\d+$/.test(rawPage) ? Number(rawPage) : 0;
  return {
    q: (params.get('q') || '').trim(),
    accountId: Number.isSafeInteger(accountNum) && accountNum > 0 ? accountNum : null,
    filter: (QUICK_FILTERS as readonly string[]).includes(rawFilter)
      ? (rawFilter as QuickFilter)
      : null,
    page: Number.isSafeInteger(pageNum * ALIAS_PAGE_SIZE) && pageNum > 0 ? pageNum : 0,
  };
}
