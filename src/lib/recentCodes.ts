import { MAIL_FRESH_MS } from './mailEvents';
import { parseSender } from './mailSender';
import { senderBrand, senderIconDomain, type SenderBrand } from './senderBrand';
import type { NewMailEvent } from './types';

export interface RecentCode {
  id: string;
  aliasId: number;
  messageId: number;
  accountId: number;
  address: string;
  isVaulted: boolean;
  platform: string;
  note: string;
  maskedAddress: string;
  receivedMs: number;
  expiresAt: number;
  otp: string;
}

export interface ArrivalRecord extends RecentCode {
  archivedMs: number;
  sender: string;
  brand: SenderBrand;
  senderDomain?: string;
  subject: string;
}

const services = [
  'Google', 'Microsoft', 'OpenAI', 'GitHub', 'Apple', 'Facebook', 'Instagram', 'Meta',
  'Discord', 'Telegram', 'Amazon', 'PayPal', 'Dropbox', 'Netflix', 'LinkedIn', 'TikTok',
  'Anthropic', 'Claude', 'Notion', 'Figma', 'Adobe', 'Steam', 'Spotify', 'Cloudflare',
  'Slack', 'Twitter', 'ChatGPT', 'Vercel', 'Stripe', 'Canva', 'Outlook', 'Shopify',
];

// A display hint, never a trust signal. Do not expose personal names under privacy mode.
function platformName(sender: string) {
  const words = sender.toLowerCase().split(/[^a-z0-9]+/);
  return services.find(service => words.includes(service.toLowerCase())) ?? '新邮件';
}

function redact(text: string, code: string) {
  const raw = text.normalize('NFKC');
  return (code ? raw.split(code).join('••••') : raw).replace(/\d(?:[\s\-–—]?\d){3,}/g, '••••');
}

function mask(address: string, width = 2) {
  const local = Array.from(address.split('@')[0]);
  const n = Math.min(width, Math.floor((local.length - 1) / 2));
  if (n < 1) return (local.length > 1 ? local[0] : '') + '•••';
  return local.slice(0, n).join('') + '•••' + local.slice(-n).join('');
}

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
export function parseArrivals(raw: unknown, now = Date.now()) {
  const data = raw as Record<string, unknown>;
  const server = data?.server_ms;
  if (!positive(server) || !Array.isArray(data.items) || data.items.length > 50 || typeof data.more !== 'boolean') {
    throw new Error('通知数据异常');
  }

  const ids = new Set<string>();
  const rows: ArrivalRecord[] = [];
  for (const entry of data.items) {
    const {alias_id, account_id, message_id, address, received_ms, archived_ms, is_vaulted, sender, subject, note, otp} = entry ?? {};
    if (!positive(alias_id) || !positive(account_id) || !positive(message_id) || !positive(received_ms) ||
        !positive(archived_ms) || typeof is_vaulted !== 'boolean' || typeof address !== 'string' ||
        !/^[^\s@]+@[^\s@]+$/.test(address) || typeof note !== 'string' || typeof sender !== 'string' ||
        typeof subject !== 'string' || typeof otp !== 'string') throw new Error('通知记录异常');
    const id = alias_id + ':' + message_id;
    if (ids.has(id)) throw new Error('通知重复');
    ids.add(id);
    // Five minutes is a display window, not a claim about the issuer's validity period.
    const age = Math.max(0, server - received_ms, server - archived_ms);
    const fresh = server + MAIL_FRESH_MS >= received_ms && age < MAIL_FRESH_MS;
    const safeNote = redact(note, otp).replace(/[^\s@]+@[^\s@]+/g, '•••').trim();
    // Resolve once before discarding the original From address.
    const from = parseSender(sender);
    const brand = senderBrand(from.name || from.full, from.email);
    rows.push({
      id, aliasId: alias_id, accountId: account_id, messageId: message_id, address,
      maskedAddress: mask(address), isVaulted: is_vaulted, otp: fresh && /^[a-zA-Z0-9]{4,8}$/.test(otp.trim()) ? otp.trim() : '',
      platform: platformName(sender), note: /^(自动创建|暂无备注|无备注)$/.test(safeNote) ? '' : safeNote,
      receivedMs: now + received_ms - server, archivedMs: archived_ms, expiresAt: now + MAIL_FRESH_MS - age,
      sender: redact(from.name || from.full, otp).replace(/[^\s@]+@[^\s@]+/g, '•••'),
      brand, senderDomain: brand === 'other' ? senderIconDomain(from.email) : undefined,
      subject: redact(subject, otp),
    });
  }
  rows.sort((a,b) => b.archivedMs - a.archivedMs || b.messageId - a.messageId || b.aliasId - a.aliasId);
  disambiguateMasks(rows);
  return { rows, more: data.more, retry: data.retry === true || data.pending === true, serverMs: server };
}

function disambiguateMasks(rows: ArrivalRecord[]) {
  const addresses = new Map<string, string>();
  const duplicate = new Set<string>();
  for (const { address, maskedAddress } of rows) {
    const first = addresses.get(maskedAddress);
    if (first && first !== address) duplicate.add(maskedAddress);
    else addresses.set(maskedAddress, address);
  }
  for (const row of rows) if (duplicate.has(row.maskedAddress)) row.maskedAddress = mask(row.address, 3);
}

// The global stream may carry exactly one current non-vault delivery. All
// coarse, malformed or ambiguous frames use the usual authenticated refresh.
export function parsePushedArrival(event: NewMailEvent, now = Date.now()) {
  if (event?.type !== 'new_mail' || event.exact !== true ||
      !Array.isArray(event.addresses) || event.addresses.length !== 1 ||
      !Array.isArray(event.synced_accounts) || event.synced_accounts.length !== 1) return null;
  const raw = event.recent as Record<string, unknown> | undefined;
  if (raw?.partial !== true || !Array.isArray(raw.items) || raw.items.length !== 1) return null;
  try {
    const parsed = parseArrivals(raw, now);
    const [row] = parsed.rows;
    if (parsed.more || parsed.retry || row.isVaulted || row.address !== event.addresses[0] ||
        row.accountId !== event.synced_accounts[0] || row.expiresAt <= now ||
        row.archivedMs > parsed.serverMs || row.receivedMs > now + MAIL_FRESH_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function mergePartialArrivals(previous: readonly ArrivalRecord[], incoming: readonly ArrivalRecord[],
  now = Date.now()) {
  const merged = new Map<string, ArrivalRecord>();
  for (const row of previous) if (row.expiresAt > now) merged.set(row.id, row);
  for (const row of incoming) merged.set(row.id, row);
  const rows = [...merged.values()].sort((a, b) =>
    b.archivedMs - a.archivedMs || b.messageId - a.messageId || b.aliasId - a.aliasId).slice(0, 50);
  // A collision can first appear when a pushed row meets the previous window.
  const masked = rows.map(row => ({ ...row, maskedAddress: mask(row.address) }));
  disambiguateMasks(masked);
  return { rows: masked, more: merged.size > 50 };
}

export function codeOnly(row: ArrivalRecord): RecentCode {
  const { sender, brand, senderDomain, subject, archivedMs, ...code } = row;
  return code;
}
