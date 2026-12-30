import type { Account, AliasItem } from './types';
export { cn } from 'cn';

/** Only unread messages and notifications. Mailbox and filter counts stay exact. */
export function formatUnreadCount(count: number, prefix: '' | '+' = ''): string {
  return count > 99 ? '99+' : prefix + count;
}

export function formatShortTime(value?: string | null): string {
  if (!value) return '—';
  const raw = String(value).trim();
  if (!raw) return '—';
  const dt = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T'));
  if (Number.isNaN(dt.getTime())) {
    return raw.length > 16 ? raw.slice(5, 16) : raw;
  }
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatAccountDisplay(acct?: Partial<Account> | null, fallbackEmail = ''): string {
  if (acct?.email_suffix) {
    const s = acct.email_suffix.trim().replace(/^@/, '');
    if (s) return `@${s}`;
  }
  if (acct?.name?.trim()) return acct.name.trim();
  const em = (acct?.email || fallbackEmail || '').trim();
  if (em.startsWith('custom@')) return `@${em.slice(7)}`;
  if (em) return em;
  return '主号';
}

export function isCustomAccount(acct?: Partial<Account> | null): boolean {
  if (!acct) return false;
  return acct.mailbox_type === 'custom' || Boolean(acct.email?.startsWith('custom@'));
}

export function accountSuffix(account: Account): string {
  return (account.email_suffix || account.email || '').trim().replace(/^.*@/, '');
}

export function maskedRelayTarget(target?: string | null): string {
  const address = target?.trim() ?? '';
  const at = address.lastIndexOf('@');
  return at > 0 ? address[0] + '•••' + address.slice(at) : '已配置收件账号';
}

export function usesLocalRelay(account: Account | null, mailHost: string): boolean {
  return Boolean(account?.imap_host?.trim() && mailHost.trim() &&
    account.imap_host.trim().toLowerCase() === mailHost.trim().toLowerCase());
}

export function parseStrictPositiveInt(raw: string, min: number, max: number): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    try {
      ta.select();
      return document.execCommand('copy');
    } finally {
      // A denied fallback can throw while the textarea still contains an OTP.
      document.body.removeChild(ta);
    }
  } catch {
    return false;
  }
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function resolveAbsoluteUrl(path?: string | null): string {
  const raw = (path || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  const suffix = raw.startsWith('/') ? raw : `/${raw}`;
  return typeof window !== 'undefined' ? `${window.location.origin}${suffix}` : suffix;
}

export function hasImapCredentials(item: AliasItem): boolean {
  return Boolean(item.address && item.imap_password && item.client_id && item.refresh_token);
}

export function formatImapExportLine(item: AliasItem): string {
  return `${item.address}----${item.imap_password}----${item.client_id}----${item.refresh_token}`;
}

export function hasLegacyDirectLink(item: AliasItem): boolean {
  return (
    item.credential_mode === 'legacy' &&
    Boolean(item.legacy_direct_link_path || item.direct_link_path)
  );
}

export function formatLegacyDirectLink(item: AliasItem): string {
  return resolveAbsoluteUrl(item.legacy_direct_link_path || item.direct_link_path);
}

export interface AliasDateGroup {
  key: string;
  label: string;
  items: AliasItem[];
}

function parseDateValue(raw?: string | null): Date | null {
  if (!raw) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const dt = new Date(text.includes('T') ? text : text.replace(' ', 'T'));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

const shanghaiDateFormatter = (() => {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    return null;
  }
})();

function shanghaiDateKey(dt: Date): string {
  if (shanghaiDateFormatter) {
    try {
      const parts = shanghaiDateFormatter.formatToParts(dt);
      const year = parts.find((p) => p.type === 'year')?.value;
      const month = parts.find((p) => p.type === 'month')?.value;
      const day = parts.find((p) => p.type === 'day')?.value;
      if (year && month && day) return `${year}-${month}-${day}`;
    } catch {
      // fall back to local timezone when Asia/Shanghai is unsupported
    }
  }
  const year = String(dt.getFullYear());
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function groupAliasesByDate(aliases: AliasItem[]): AliasDateGroup[] {
  const map = new Map<string, Array<{ item: AliasItem; time: number }>>();
  for (const item of aliases) {
    const dt = parseDateValue(item.created_at);
    const key = dt ? shanghaiDateKey(dt) : 'unknown';
    const entry = { item, time: dt ? dt.getTime() : 0 };
    const bucket = map.get(key);
    if (bucket) bucket.push(entry);
    else map.set(key, [entry]);
  }
  const keys = Array.from(map.keys()).sort((a, b) => {
    if (a === 'unknown') return 1;
    if (b === 'unknown') return -1;
    return b.localeCompare(a);
  });
  return keys.map((key) => {
    const bucket = map.get(key) || [];
    bucket.sort((a, b) => {
      if (a.time !== b.time) return b.time - a.time;
      return a.item.address.localeCompare(b.item.address);
    });
    const items = bucket.map((entry) => entry.item);
    const label =
      key === 'unknown'
        ? '历史账号（无创建日期）'
        : `${key.slice(0, 4)}年${key.slice(5, 7)}月${key.slice(8, 10)}日`;
    return { key, label, items };
  });
}
