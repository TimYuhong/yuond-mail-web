import { api } from './api';
import { normalizeMailAddress } from './mailCache';
import { parseMailListItem, parseServerTimestampMs } from './mailEvents';
import type { MailListItem, MailListResponse } from './types';

const TTL = 30_000;
const REVALIDATE_AFTER_MS = 5_000;
const CAPACITY = 40;

type Entry = {
  address: string;
  aliasId: number;
  message: MailListItem;
  total?: number;
  revision: number;
  suspended?: boolean;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
};
type LatestPage = Pick<MailListResponse, 'address' | 'alias_id' | 'total_count' | 'messages'>;
type Flight = {
  address: string;
  controller: AbortController;
  users: number;
  tracker: boolean;
  revision: number;
  result: Promise<LatestPage>;
};

const entries = new Map<string, Entry>();
const flights = new Map<string, Flight>();
// Detached lookups still belong to the session until their last consumer leaves.
const active = new Set<AbortController>();
let revision = 0;

function validAlias(id: number) {
  return Number.isSafeInteger(id) && id > 0;
}

function evict(key: string) {
  const entry = entries.get(key);
  if (entry) clearTimeout(entry.timer);
  entries.delete(key);
}

function store(key: string, address: string, aliasId: number, message: MailListItem, total?: number, started = revision) {
  evict(key);
  if (entries.size >= CAPACITY) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) evict(oldest);
  }
  const timer = setTimeout(() => evict(key), TTL);
  entries.set(key, { address, aliasId, message, total, revision: started, expires: Date.now() + TTL, timer });
}

function currentEntry(address: string, aliasId: number, sessionGen: number, now: number): Entry | null {
  const key = sessionGen + ':' + normalizeMailAddress(address);
  const entry = entries.get(key);
  if (!entry) return null;
  if (now >= entry.expires) {
    evict(key);
    return null;
  }
  return !entry.suspended && entry.aliasId === aliasId ? entry : null;
}

export function peekLatest(address: string, aliasId: number, sessionGen: number): MailListItem | null {
  return currentEntry(address, aliasId, sessionGen, Date.now())?.message ?? null;
}

export function latestNeedsRevalidation(address: string, aliasId: number, sessionGen: number): boolean {
  const now = Date.now();
  const entry = currentEntry(address, aliasId, sessionGen, now);
  return entry !== null && now - (entry.expires - TTL) > REVALIDATE_AFTER_MS;
}

export function evictLatestIfOlder(
  address: string, aliasId: number, sessionGen: number, latestMs: number
): void {
  if (!Number.isFinite(latestMs)) return;
  const key = sessionGen + ':' + normalizeMailAddress(address);
  const entry = entries.get(key);
  if (!entry || entry.aliasId !== aliasId) return;
  const receivedMs = parseServerTimestampMs(entry.message.received_at);
  if (Math.floor(receivedMs / 1000) < Math.floor(latestMs / 1000)) evict(key);
}

export function invalidateLatest(address?: string): void {
  const target = address === undefined ? undefined : normalizeMailAddress(address);
  ++revision;
  for (const [key, entry] of entries) {
    if (target === undefined || entry.address === target) evict(key);
  }
  for (const [key, flight] of flights) {
    if (target !== undefined && flight.address !== target) continue;
    // Existing callers own their results. New callers must start after the event.
    flights.delete(key);
  }
}

// A redacted event hides old OTPs immediately. Keep the original TTL while
// the tracker checks which mailboxes actually changed.
export function suspendVaultLatest(addresses: ReadonlySet<string>): number {
  ++revision;
  for (const entry of entries.values()) {
    if (addresses.has(entry.address)) entry.suspended = true;
  }
  for (const [key, flight] of flights) {
    if (addresses.has(flight.address)) flights.delete(key);
  }
  return revision;
}

function matchesSnapshot(entry: Entry, total: number, latest: number) {
  return entry.total === total &&
    Math.floor(parseServerTimestampMs(entry.message.received_at) / 1000) === Math.floor(latest / 1000);
}

export function confirmVaultLatest(
  address: string, aliasId: number, sessionGen: number, total: number, latest: number,
  unchanged: boolean, eventRevision: number
): void {
  const key = sessionGen + ':' + address;
  // An address newly discovered in this snapshot was unknown at push time.
  const flight = flights.get(key);
  if (flight && flight.revision < eventRevision) flights.delete(key);
  const entry = entries.get(key);
  if (!entry) return;
  if (entry.aliasId !== aliasId || !matchesSnapshot(entry, total, latest) ||
      (entry.revision < eventRevision && !unchanged)) evict(key);
  else entry.suspended = false;
}

export function resetLatestSession(): void {
  invalidateLatest();
  for (const controller of active) controller.abort();
  active.clear();
}

// A vault snapshot and its candidate pages may span a push or session reset.
export function latestRevision() {
  return revision;
}

export function seedLatest(address: string, aliasId: number, sessionGen: number, message: MailListItem, total?: number): void {
  const target = normalizeMailAddress(address);
  const parsed = parseMailListItem(message);
  if (!target || !validAlias(aliasId) || !parsed) return;
  const key = sessionGen + ':' + target;
  // Vault notifications only fill gaps. Never supersede an independent lookup.
  if (!flights.has(key) && !entries.has(key)) store(key, target, aliasId, parsed, total);
}

async function load(address: string, signal: AbortSignal) {
  const page = await api.listMessages(address, { limit: 1, signal });
  if (typeof page?.address !== 'string' || !Array.isArray(page.messages)) {
    throw new Error('最新来信响应异常，已隐藏预览');
  }
  if (normalizeMailAddress(page.address) !== address) throw new Error('来信地址不匹配，已隐藏预览');
  if (!validAlias(page.alias_id)) throw new Error('邮箱标识不匹配，已隐藏预览');
  const message = parseMailListItem(page.messages[0]);
  if (page.messages.length && !message) throw new Error('最新来信消息无效，已隐藏预览');
  return { address, alias_id: page.alias_id, total_count: page.total_count, messages: message ? [message] : [] };
}

export async function fetchLatest(
  address: string, aliasId: number | undefined, sessionGen: number, signal?: AbortSignal
): Promise<MailListItem | null> {
  const page = await requestLatest(address, aliasId, sessionGen, false, signal);
  return page.messages[0] ?? null;
}

export async function fetchVaultLatest(
  address: string, aliasId: number, sessionGen: number, total: number, latest: number, signal: AbortSignal
): Promise<LatestPage> {
  signal.throwIfAborted();
  const now = Date.now();
  const entry = currentEntry(address, aliasId, sessionGen, now);
  if (entry && now - (entry.expires - TTL) <= REVALIDATE_AFTER_MS && matchesSnapshot(entry, total, latest)) {
    return { address: entry.address, alias_id: entry.aliasId, total_count: total, messages: [entry.message] };
  }
  return requestLatest(address, aliasId, sessionGen, true, signal);
}

async function requestLatest(
  address: string, aliasId: number | undefined, sessionGen: number, tracker: boolean, signal?: AbortSignal
): Promise<LatestPage> {
  const target = normalizeMailAddress(address);
  if (!target || (aliasId !== undefined && !validAlias(aliasId))) throw new Error('邮箱标识无效');
  signal?.throwIfAborted();
  const key = sessionGen + ':' + target;
  let flight = flights.get(key);
  if (!flight) {
    const controller = new AbortController();
    flight = { address: target, controller, users: 0, tracker, revision, result: load(target, controller.signal) };
    flights.set(key, flight);
    active.add(controller);
  }
  const shared = flight;
  if (tracker) shared.tracker = true;
  ++shared.users;
  return new Promise((resolve, reject) => {
    let done = false;
    const release = () => {
      done = true;
      signal?.removeEventListener('abort', cancel);
      shared.controller.signal.removeEventListener('abort', cancel);
      if (--shared.users === 0) {
        active.delete(shared.controller);
        if (flights.get(key) === shared) flights.delete(key);
      }
    };
    const cancel = () => {
      release();
      if (!shared.users) shared.controller.abort();
      reject(signal?.reason ?? shared.controller.signal.reason);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    shared.controller.signal.addEventListener('abort', cancel, { once: true });
    shared.result.then((page) => {
      if (done) return;
      const current = flights.get(key) === shared;
      release();
      if (aliasId !== undefined && page.alias_id !== aliasId) return reject(new Error('邮箱标识不匹配，已隐藏预览'));
      // A tracker participating in this lookup owns the stricter snapshot checks and seed.
      if (!current || shared.tracker) return resolve(page);
      const message = page.messages[0];
      if (!message) {
        ++revision;
        evict(key);
      } else if (entries.get(key)?.message !== message) {
        store(key, target, page.alias_id, message, page.total_count, shared.revision);
      }
      resolve(page);
    }, (error) => {
      if (done) return;
      release();
      reject(error);
    });
  });
}
