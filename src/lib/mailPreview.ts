import { api } from './api';
import { normalizeMailAddress, type CachedMailContent } from './mailCache';
import type { MailDetail } from './types';

export function checkDetailTarget(detail: MailDetail, address: string, id: number, aliasId?: number) {
  if (detail.id !== id || normalizeMailAddress(detail.address) !== normalizeMailAddress(address) ||
      (aliasId !== undefined && detail.alias_id !== aliasId)) {
    throw new Error('邮件与当前邮箱或所选邮件不匹配');
  }
}

export async function fetchPreviewContent(
  address: string, id: number, signal: AbortSignal, aliasId?: number
): Promise<CachedMailContent> {
  const detail = await api.getMessageDetail(id, address, { preview: true, signal });
  checkDetailTarget(detail, address, id, aliasId);
  // The standalone /html endpoint marks mail read. A preview is final even without HTML.
  const html = typeof detail.html === 'string' && detail.html.trim() ? detail.html : '';
  return { detail, html, htmlResolved: true };
}
