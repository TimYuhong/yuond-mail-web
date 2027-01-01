import { historyQuery, parseHistory, HISTORY_SIZE, type InboxFilter } from './inboxHistory';
import { clearTaskSession, batchReceipt, reserveBatch, startTask } from './tasks';
import { ACCOUNTS_CACHE_TTL_MS, DOMAINS_CACHE_TTL_MS, DirectoryCache, directoryCache } from './directoryCache';
import { mailCache } from './mailCache';
import { ALIAS_PAGE_SIZE, parseAliasSearchParams } from './aliasRoute';
import { InboxNavigation, ListNavigation } from './listNavigation';
import { startListRead } from './browserPerformance';
import { detectAdminBase, getApiBase, getMailBoxBase } from './runtime';
import type {
  Account,
  AccountDetailResponse,
  AccountUpsertPayload,
  AliasCounts,
  AliasFilter,
  AliasItem,
  AppleAuthStartResponse,
  AppleSessionInfo,
  ArrivalTrend,
  AuditEntry,
  AutoCreationInfo,
  DomainCheckMxResponse,
  DomainCreateResponse,
  DomainsResponse,
  LogEntry,
  LogsResponse,
  MaddyRelayBindResponse,
  MaddyRelayProvisionResponse,
  MaddyRelayVerificationCodeResponse,
  MailDetail,
  MailListResponse,
  Pagination,
  SessionInfo,
  ShortLinkItem,
  ShortLinksBatchResponse,
  UnreadEntry,
  VaultBatchDeleteResponse,
  VaultListResponse,
} from './types';

type RawRecord = Record<string, unknown>;

interface AliasQuery {
  accountId?: number | null;
  query?: string;
  filter?: AliasFilter;
  limit?: number;
  offset?: number;
}
type AliasPage = { items: AliasItem[]; pagination: Pagination; counts?: AliasCounts };

function aliasesUrl(params: AliasQuery) {
  const qs = new URLSearchParams();
  qs.set('limit', String(params.limit ?? 50));
  qs.set('offset', String(params.offset ?? 0));
  if (params.accountId) qs.set('account_id', String(params.accountId));
  if (params.query?.trim()) qs.set('query', params.query.trim());
  if (params.filter) qs.set('filter', params.filter);
  return getApiBase() + '/aliases?' + qs;
}

function asRecord(value: unknown): RawRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RawRecord) : {};
}

function pickValue(rec: RawRecord, ...keys: string[]): unknown {
  for (const key of keys) {
    const val = rec[key];
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

function pickString(rec: RawRecord, ...keys: string[]): string | undefined {
  const val = pickValue(rec, ...keys);
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return String(val);
  return undefined;
}

function pickNullableString(rec: RawRecord, ...keys: string[]): string | null | undefined {
  for (const key of keys) {
    if (!(key in rec)) continue;
    const val = rec[key];
    if (val === null) return null;
    if (val === undefined) continue;
    if (typeof val === 'string') return val;
    if (typeof val === 'number') return String(val);
  }
  return undefined;
}

function pickNumber(rec: RawRecord, ...keys: string[]): number | undefined {
  const val = pickValue(rec, ...keys);
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() && Number.isFinite(Number(val))) return Number(val);
  return undefined;
}

function pickBoolean(rec: RawRecord, fallback: boolean, ...keys: string[]): boolean {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
      const lower = val.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
    }
  }
  return fallback;
}

export function normalizeAliasCount(value: unknown): number | null {
  const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function checkAccountResponse(payload: unknown) {
  const result = asRecord(payload);
  if (result.ok !== false && result.success !== false && !result.error) return;
  const error = asRecord(result.error);
  throw new Error(
    pickString(error, 'message') || pickString(result, 'detail', 'message', 'error') || '请求失败'
  );
}

function normalizeAccount(raw: unknown): Account {
  const rec = asRecord(raw);
  return {
    id: pickNumber(rec, 'id') ?? 0,
    name: pickString(rec, 'name') ?? '',
    email: pickString(rec, 'email') ?? '',
    mailbox_type: pickString(rec, 'mailbox_type', 'mailboxType'),
    provider: pickString(rec, 'provider'),
    email_suffix: pickString(rec, 'email_suffix', 'emailSuffix'),
    imap_host: pickString(rec, 'imap_host', 'imapHost'),
    imap_port: pickNumber(rec, 'imap_port', 'imapPort'),
    imap_username: pickString(rec, 'imap_username', 'imapUsername'),
    enabled: pickBoolean(rec, true, 'enabled'),
    last_sync_status: pickString(rec, 'last_sync_status', 'lastSyncStatus') ?? '',
    last_sync_error: pickString(rec, 'last_sync_error', 'lastSyncError'),
    last_synced_at: pickNullableString(rec, 'last_synced_at', 'lastSyncedAt'),
    alias_count: normalizeAliasCount(pickValue(rec, 'alias_count', 'aliasCount')),
  };
}

function normalizeAliasItem(raw: unknown): AliasItem {
  const rec = asRecord(raw);
  const progressRaw = pickValue(rec, 'sync_progress', 'syncProgress');
  const progressRec = asRecord(progressRaw);
  const hasProgress = Boolean(progressRaw && typeof progressRaw === 'object');
  return {
    id: pickNumber(rec, 'id') ?? 0,
    account_id: pickNumber(rec, 'account_id', 'accountId') ?? 0,
    account_email: pickString(rec, 'account_email', 'accountEmail'),
    address: pickString(rec, 'address') ?? '',
    label: pickString(rec, 'label') ?? '',
    enabled: pickBoolean(rec, true, 'enabled'),
    last_sync_status: pickString(rec, 'last_sync_status', 'lastSyncStatus') ?? '',
    last_sync_error: pickString(rec, 'last_sync_error', 'lastSyncError'),
    last_synced_at: pickNullableString(rec, 'last_synced_at', 'lastSyncedAt'),
    last_accessed_at: pickNullableString(rec, 'last_accessed_at', 'lastAccessedAt'),
    latest_received_at: pickNullableString(rec, 'latest_received_at', 'latestReceivedAt'),
    created_at: pickNullableString(rec, 'created_at', 'createdAt'),
    updated_at: pickNullableString(rec, 'updated_at', 'updatedAt'),
    api_key: pickString(rec, 'api_key', 'apiKey'),
    api_key_prefix: pickString(rec, 'api_key_prefix', 'apiKeyPrefix'),
    imap_password: pickString(rec, 'imap_password', 'imapPassword'),
    client_id: pickString(rec, 'client_id', 'clientId'),
    refresh_token: pickString(rec, 'refresh_token', 'refreshToken'),
    credential_mode: pickString(rec, 'credential_mode', 'credentialMode'),
    credential_version: pickNumber(rec, 'credential_version', 'credentialVersion'),
    otp_url: pickString(rec, 'otp_url', 'otpUrl'),
    otp_url_path: pickString(rec, 'otp_url_path', 'otpUrlPath'),
    direct_link_path: pickString(rec, 'direct_link_path', 'directLinkPath'),
    legacy_direct_link_path: pickString(rec, 'legacy_direct_link_path', 'legacyDirectLinkPath'),
    sync_progress: hasProgress
      ? {
          active: pickBoolean(progressRec, false, 'active'),
          source: pickString(progressRec, 'source'),
          stage: pickString(progressRec, 'stage'),
          percentage: pickNumber(progressRec, 'percentage') ?? null,
        }
      : null,
    unread: normalizeAliasCount(pickValue(rec, 'unread')) ?? undefined,
  };
}

function normalizeAppleSession(raw: unknown): AppleSessionInfo | null {
  if (raw === null || raw === undefined) return null;
  const rec = asRecord(raw);
  if (Object.keys(rec).length === 0) return null;
  return {
    status: pickString(rec, 'status'),
    apple_id: pickString(rec, 'apple_id', 'appleId'),
    region: pickString(rec, 'region'),
    authenticated_at: pickNullableString(rec, 'authenticated_at', 'authenticatedAt'),
    expires_at: pickNullableString(rec, 'expires_at', 'expiresAt'),
    updated_at: pickString(rec, 'updated_at', 'updatedAt'),
  };
}

function normalizeAutoCreation(raw: unknown): AutoCreationInfo | null {
  if (raw === null || raw === undefined) return null;
  const rec = asRecord(raw);
  if (Object.keys(rec).length === 0) return null;
  const plannedRaw = pickValue(rec, 'planned_times', 'plannedTimes');
  return {
    enabled: pickBoolean(rec, false, 'enabled'),
    task_id: pickString(rec, 'task_id', 'taskId'),
    target_count: pickNumber(rec, 'target_count', 'targetCount'),
    completed_count: pickNumber(rec, 'completed_count', 'completedCount'),
    task_state: pickString(rec, 'task_state', 'taskState'),
    status: pickString(rec, 'status'),
    next_run_at: pickNullableString(rec, 'next_run_at', 'nextRunAt'),
    planned_at: pickNullableString(rec, 'planned_at', 'plannedAt'),
    planned_times: Array.isArray(plannedRaw)
      ? plannedRaw.filter((x): x is string => typeof x === 'string')
      : undefined,
    last_attempted_at: pickNullableString(rec, 'last_attempted_at', 'lastAttemptedAt'),
    last_created_at: pickNullableString(rec, 'last_created_at', 'lastCreatedAt'),
    last_alias_address: pickString(rec, 'last_alias_address', 'lastAliasAddress'),
    last_error: pickString(rec, 'last_error', 'lastError'),
  };
}

function normalizeAuditEntry(raw: unknown): AuditEntry {
  const rec = asRecord(raw);
  const resourceId = pickValue(rec, 'resource_id', 'resourceId', 'target_id', 'targetId');
  return {
    id: pickNumber(rec, 'id') ?? 0,
    username: pickString(rec, 'username', 'actor', 'user'),
    action: pickString(rec, 'action'),
    resource_type: pickString(rec, 'resource_type', 'resourceType', 'target_type', 'targetType'),
    resource_id: typeof resourceId === 'string' || typeof resourceId === 'number' ? resourceId : undefined,
    result: pickString(rec, 'result', 'status'),
    request_id: pickString(rec, 'request_id', 'requestId'),
    created_at: pickString(rec, 'created_at', 'createdAt', 'timestamp', 'time'),
  };
}

function pickRecord(...values: unknown[]): Record<string, unknown> | null {
  for (const value of values) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    if (typeof value === 'string' && value.trim()) {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore malformed attribute strings
      }
    }
  }
  return null;
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : value;
    const dt = new Date(ms);
    if (!Number.isNaN(dt.getTime())) return dt.toISOString();
  }
  return undefined;
}

function normalizeLogEntry(raw: unknown, fallbackId = 0): LogEntry {
  const rec = asRecord(raw);
  const attributes = pickRecord(
    rec.attributes,
    rec.attrs,
    rec.fields,
    rec.context,
    rec.meta,
    rec.metadata,
    rec.details,
    rec.data
  );
  return {
    id: pickNumber(rec, 'id') ?? fallbackId,
    level: pickString(rec, 'level', 'severity'),
    message: pickString(rec, 'message', 'msg'),
    source: pickString(rec, 'source', 'scope', 'logger', 'module', 'component', 'service'),
    account_id: pickNumber(rec, 'account_id', 'accountId') ?? null,
    account_name: pickString(rec, 'account_name', 'accountName'),
    account_email: pickString(rec, 'account_email', 'accountEmail'),
    alias_id: pickNumber(rec, 'alias_id', 'aliasId') ?? null,
    address: pickString(rec, 'address'),
    request_id: pickString(rec, 'request_id', 'requestId'),
    created_at: normalizeTimestamp(pickValue(rec, 'created_at', 'createdAt', 'timestamp', 'time', 'ts')),
    attributes,
  };
}

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code = '') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

class MailWebApi {
  csrfToken = '';
  onUnauthorized?: () => void;
  private sessionSeq = 0;
  private readonly inboxReads = new DirectoryCache();
  private readonly aliases = new DirectoryCache({ singlePage: true });
  private readonly vault = new DirectoryCache({ singlePage: true });
  private live = false;
  readonly listNavigation = new ListNavigation();
  readonly inboxNavigation = new InboxNavigation();

  prepareList(path: string, current: string, inboxScope: object) {
    const [page, query] = path.split('?');
    if (page === '/inbox' && current !== page && this.live && !document.hidden) {
      this.listNavigation.cancel();
      return this.inboxNavigation.start(inboxScope, (filter, cursor, signal) =>
        this.listInbox(filter, cursor, signal));
    }
    this.inboxNavigation.cancel();
    if (!this.live || document.hidden || current === page) return this.listNavigation.cancel();
    if (page === '/vault') {
      if (this.peekVault()) return this.listNavigation.cancel();
      return this.listNavigation.start(path, signal => this.listVault({ signal, reuse: true }));
    }
    if (page === '/aliases') {
      const { accountId, filter, q, page: index } = parseAliasSearchParams(new URLSearchParams(query));
      const params: AliasQuery = { accountId, filter: filter ?? 'all', limit: ALIAS_PAGE_SIZE };
      if (q || index || this.peekAliases(params)) return this.listNavigation.cancel();
      return this.listNavigation.start(path, signal => this.listAliases({ ...params, signal, reuse: true }));
    }
    this.listNavigation.cancel();
  }

  // Only a continuous foreground SSE session may reuse a recent route snapshot.
  invalidateLists(live = this.live) {
    this.listNavigation.cancel();
    this.inboxNavigation.cancel();
    this.live = live;
    this.aliases.invalidate();
    this.vault.invalidate();
  }

  resetInboxScope() {
    this.inboxReads.clearAll();
    this.invalidateLists();
  }

  resetSession(): void {
    this.sessionSeq += 1;
    this.resetDirectorySession();
    this.csrfToken = '';
    mailCache.clearAll();
  }

  invalidateDirectory(): void {
    this.invalidateLists();
    directoryCache.invalidate();
  }

  resetDirectorySession(): void {
    this.listNavigation.cancel();
    this.inboxNavigation.cancel();
    this.live = false;
    this.inboxReads.clearAll();
    this.aliases.clearAll();
    this.vault.clearAll();
    clearTaskSession();
    directoryCache.clearAll();
  }

  private handleUnauthorized(reqSeq: number, reqCsrf: string): void {
    if (this.sessionSeq !== reqSeq || this.csrfToken !== reqCsrf) return;
    this.resetSession();
    if (this.onUnauthorized) {
      this.onUnauthorized();
    }
  }

  private buildHeaders(extra: Record<string, string> = {}, isWrite = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...extra,
    };
    if (isWrite && this.csrfToken) {
      headers['X-CSRF-Token'] = this.csrfToken;
    }
    return headers;
  }

  private async requestJson<T>(
    url: string,
    opts: RequestInit & {
      isWrite?: boolean;
      skipAuthCallback?: boolean;
      invalidateDirectory?: boolean;
      onRequestId?: (id: string) => void;
      listRoute?: 'aliases' | 'vault' | 'inbox';
    } = {}
  ): Promise<T> {
    const {
      isWrite = false,
      skipAuthCallback = false,
      invalidateDirectory = false,
      onRequestId,
      listRoute,
      headers: customHeaders,
      ...rest
    } = opts;
    const reqSeq = this.sessionSeq;
    const reqCsrf = this.csrfToken;
    const finishRead = listRoute && startListRead(listRoute);
    const res = await fetch(url, {
      ...rest,
      credentials: 'include',
      headers: this.buildHeaders((customHeaders as Record<string, string>) || {}, isWrite),
    });
    onRequestId?.(res.headers.get('X-Request-ID') ?? '');
    const current = this.sessionSeq === reqSeq;
    if (current && isWrite) {
      this.inboxReads.invalidate();
      this.invalidateLists();
    }
    if (res.ok && current && invalidateDirectory) {
      directoryCache.invalidate();
    }
    if (res.ok && current && isWrite && (rest.method === 'DELETE' || rest.method === 'PATCH' ||
        url.endsWith('/vault') || url.endsWith('/vault/batch-delete'))) {
      window.dispatchEvent(new Event('yuond:mail-updated'));
    }
    if (res.ok && current && isWrite && /\/(?:read|unread|mark-all-read)(?:\?|$)/.test(url)) {
      window.dispatchEvent(new Event('yuond:mail-flags'));
    }
    if (res.status === 204) return undefined as T;

    const text = await res.text();
    if (res.ok && current) finishRead?.();
    const trimmed = text.trim();
    let payload: unknown = null;
    if (trimmed.length > 0) {
      try {
        payload = JSON.parse(trimmed);
      } catch {
        if (res.ok) {
          throw new ApiError('服务返回非 JSON 响应', res.status, 'INVALID_JSON');
        }
        payload = null;
      }
    }

    if (!res.ok) {
      if (res.status === 401 && !skipAuthCallback) {
        this.handleUnauthorized(reqSeq, reqCsrf);
      }
      let message = `HTTP ${res.status}`;
      let code = '';
      if (payload && typeof payload === 'object') {
        const p = payload as Record<string, unknown>;
        const err = p.error;
        if (err && typeof err === 'object') {
          const e = err as Record<string, unknown>;
          if (typeof e.message === 'string' && e.message) message = e.message;
          if (typeof e.code === 'string') code = e.code;
        } else if (typeof p.detail === 'string' && p.detail) {
          message = p.detail;
        } else if (typeof p.message === 'string' && p.message) {
          message = p.message;
        }
      }
      throw new ApiError(message, res.status, code);
    }

    if (trimmed.length > 0 && payload === null) {
      throw new ApiError('服务返回非 JSON 响应', res.status, 'INVALID_JSON');
    }

    return payload as T;
  }

  private unwrapData<T>(payload: unknown): T {
    if (payload && typeof payload === 'object' && 'data' in payload) {
      return (payload as { data: T }).data;
    }
    return payload as T;
  }

  // ---------- Auth ----------
  async login(username: string, password: string): Promise<SessionInfo> {
    this.resetSession();
    const loginSeq = this.sessionSeq;
    const csrfRaw = await this.requestJson<unknown>(`${getApiBase()}/auth/csrf`, {
      skipAuthCallback: true,
    });
    const csrfData = this.unwrapData<{ csrf_token?: string }>(csrfRaw);
    const loginCsrf = csrfData?.csrf_token || '';
    if (this.sessionSeq === loginSeq) {
      this.csrfToken = loginCsrf;
    }
    const raw = await this.requestJson<unknown>(`${getApiBase()}/auth/login`, {
      method: 'POST',
      isWrite: true,
      skipAuthCallback: true,
      headers: {
        'Content-Type': 'application/json',
        ...(loginCsrf ? { 'X-CSRF-Token': loginCsrf } : {}),
      },
      body: JSON.stringify({ username: username.trim(), password }),
    });
    const session = this.unwrapData<SessionInfo>(raw);
    if (this.sessionSeq === loginSeq) {
      this.csrfToken = session?.csrf_token || '';
    }
    return session;
  }

  async getSession(skipAuthCallback = false): Promise<SessionInfo> {
    const reqSeq = this.sessionSeq;
    const raw = await this.requestJson<unknown>(`${getApiBase()}/auth/session`, {
      skipAuthCallback,
    });
    const unwrapped = this.unwrapData<unknown>(raw);
    const session = asRecord(unwrapped);
    const csrfToken = typeof session.csrf_token === 'string' ? session.csrf_token : '';
    const admin = asRecord(session.admin);
    const username = typeof admin.username === 'string' ? admin.username : '';
    if (
      !unwrapped ||
      typeof unwrapped !== 'object' ||
      Array.isArray(unwrapped) ||
      (!csrfToken && !username)
    ) {
      throw new ApiError('会话响应无效', 401, 'INVALID_SESSION');
    }
    const valid = unwrapped as SessionInfo;
    if (csrfToken && this.sessionSeq === reqSeq) {
      this.csrfToken = csrfToken;
    }
    return valid;
  }

  async logout(): Promise<void> {
    const logoutCsrf = this.csrfToken;
    const logoutSeq = this.sessionSeq;
    try {
      await this.requestJson(`${getApiBase()}/auth/logout`, {
        method: 'POST',
        isWrite: true,
        skipAuthCallback: true,
        headers: logoutCsrf ? { 'X-CSRF-Token': logoutCsrf } : undefined,
      });
    } finally {
      if (this.sessionSeq === logoutSeq) {
        this.resetSession();
      }
    }
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.requestJson(`${getApiBase()}/auth/password`, {
      method: 'PUT',
      isWrite: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
      }),
    });
  }

  // ---------- Accounts ----------
  // Read through the same TTL and invalidation checks as listAccounts/listDomains.
  peekDirectory() {
    return {
      accounts: directoryCache.peek<Account[]>('accounts'),
      domains: directoryCache.peek<DomainsResponse>('domains'),
    };
  }

  peekAccount(accountId: number): Account | undefined {
    if (!Number.isSafeInteger(accountId) || accountId <= 0) return undefined;
    return directoryCache.peek<Account[]>('accounts')?.find((account) => account.id === accountId);
  }

  async listAccounts(signal?: AbortSignal): Promise<Account[]> {
    return directoryCache.load(
      'accounts',
      ACCOUNTS_CACHE_TTL_MS,
      (fetchSignal) => this.fetchAccounts(fetchSignal),
      signal
    );
  }

  private async fetchAccounts(signal: AbortSignal): Promise<Account[]> {
    const all: Account[] = [];
    let offset = 0;
    const limit = 200;
    for (let i = 0; i < 1000; i += 1) {
      const raw = await this.requestJson<unknown>(
        `${getApiBase()}/accounts?limit=${limit}&offset=${offset}`,
        { signal }
      );
      checkAccountResponse(raw);
      const data = asRecord(this.unwrapData<unknown>(raw));
      checkAccountResponse(data);
      const list = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.accounts)
          ? data.accounts
          : null;
      if (!list) throw new Error('主号列表数据异常');
      const pageItems = list.map(normalizeAccount);
      if (pageItems.some(({ id }) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error('主号数据异常');
      }
      all.push(...pageItems);
      const pag = asRecord(data.pagination);
      const total =
        pickNumber(pag, 'total') ?? pickNumber(data, 'total') ?? offset + pageItems.length;
      const hasMoreRaw =
        pickValue(pag, 'has_more', 'hasMore') ?? pickValue(data, 'has_more', 'hasMore');
      const hasMore =
        typeof hasMoreRaw === 'boolean'
          ? hasMoreRaw
          : pageItems.length > 0 && offset + pageItems.length < total;
      const nextOffset = offset + pageItems.length;
      if (!pageItems.length && (hasMore || offset < total)) throw new Error('主号列表数据不完整');
      if (!hasMore) return all;
      offset = nextOffset;
    }
    throw new Error('主号列表分页异常');
  }

  async getAccountDetail(accountId: number, signal?: AbortSignal): Promise<AccountDetailResponse> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}`,
      { signal }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    const vaultCountRaw = data.account_vault_count;
    const accountVaultCount =
      typeof vaultCountRaw === 'number' && Number.isSafeInteger(vaultCountRaw) && vaultCountRaw >= 0
        ? vaultCountRaw
        : undefined;
    return {
      account: normalizeAccount(data.account),
      aliases: Array.isArray(data.aliases) ? data.aliases.map(normalizeAliasItem) : [],
      sync_pending: typeof data.sync_pending === 'boolean' ? data.sync_pending : undefined,
      account_vault_count: accountVaultCount,
      apple_session: normalizeAppleSession(data.apple_session ?? data.appleSession),
      auto_creation: normalizeAutoCreation(data.auto_creation ?? data.autoCreation),
    };
  }

  async createAccount(payload: AccountUpsertPayload): Promise<Account> {
    const raw = await this.requestJson<unknown>(`${getApiBase()}/accounts`, {
      method: 'POST',
      isWrite: true,
      invalidateDirectory: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = this.unwrapData<{ account?: Account } & Account>(raw);
    return data?.account || data;
  }

  async updateAccount(accountId: number, payload: AccountUpsertPayload): Promise<Account> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}`,
      {
        method: 'PUT',
        isWrite: true,
        invalidateDirectory: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    const data = this.unwrapData<{ account?: Account } & Account>(raw);
    return data?.account || data;
  }

  async deleteAccount(accountId: number): Promise<void> {
    await this.requestJson(`${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}`, {
      method: 'DELETE',
      isWrite: true,
      invalidateDirectory: true,
    });
  }

  async syncAccount(accountId: number, signal?: AbortSignal): Promise<void> {
    const result = await this.requestJson(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/sync`,
      { method: 'POST', isWrite: true, invalidateDirectory: true, signal }
    );
    checkAccountResponse(result);
  }

  async startAppleAuth(
    accountId: number,
    payload: { apple_id: string; password: string; region: string }
  ): Promise<AppleAuthStartResponse> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/apple-auth`,
      {
        method: 'POST',
        isWrite: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apple_id: payload.apple_id.trim(),
          password: payload.password,
          region: payload.region,
        }),
      }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    const session = normalizeAppleSession(data.apple_session ?? data.appleSession);
    return {
      status: pickString(data, 'status'),
      challenge_id: pickString(data, 'challenge_id', 'challengeId'),
      flow: pickString(data, 'flow'),
      ...(session ? { apple_session: session } : {}),
    };
  }

  async verifyAppleAuth(
    accountId: number,
    payload: { code: string; challenge_id?: string; flow?: string }
  ): Promise<{ status?: string; apple_session?: AppleSessionInfo | null }> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/apple-auth/verify`,
      {
        method: 'POST',
        isWrite: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: payload.code.trim(),
          challenge_id: payload.challenge_id || '',
          ...(payload.flow ? { flow: payload.flow } : {}),
        }),
      }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    return {
      status: pickString(data, 'status'),
      apple_session: normalizeAppleSession(data.apple_session ?? data.appleSession),
    };
  }

  async updateAutoCreation(
    accountId: number,
    enabled: boolean,
    targetCount?: number
  ): Promise<AutoCreationInfo | null> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/aliases/auto-create`,
      {
        method: 'PUT',
        isWrite: true,
        invalidateDirectory: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          ...(enabled && targetCount ? { target_count: targetCount } : {}),
        }),
      }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    return normalizeAutoCreation(data.auto_creation ?? data.autoCreation ?? data);
  }

  async createAliasNow(accountId: number): Promise<AliasItem> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/aliases/create-now`,
      {
        method: 'POST',
        isWrite: true,
        invalidateDirectory: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    return normalizeAliasItem(data.alias ?? data);
  }

  async clearAppleAuth(accountId: number): Promise<void> {
    await this.requestJson(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/apple-auth`,
      { method: 'DELETE', isWrite: true }
    );
  }

  async syncAppleAliases(accountId: number): Promise<{ total?: number; created_count?: number }> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/aliases/sync`,
      { method: 'POST', isWrite: true, invalidateDirectory: true }
    );
    const data = this.unwrapData<{ summary?: { total?: number; created_count?: number } }>(raw);
    return data?.summary || {};
  }

  async createRandomAliases(accountId: number, count: number) {
    const release = reserveBatch(accountId);
    const update = startTask('随机生成邮箱', `主号 #${accountId} · ${count} 个`);
    let requestId = '';
    try {
      const raw = await this.requestJson<unknown>(
        `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/aliases/random`,
        {
          method: 'POST',
          isWrite: true,
          invalidateDirectory: true,
          onRequestId: id => { requestId = id; },
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ count }),
        }
      );
      const receipt = batchReceipt(this.unwrapData<Parameters<typeof batchReceipt>[0]>(raw));
      if (receipt.count !== count) throw new Error('请核对生成数量');
      update({ state: 'done', requestId, summary: `已生成 ${receipt.count} 个邮箱`, addresses: receipt.addresses });
      return receipt.count;
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        update({ state: 'failed', requestId, summary: `请求被拒绝（HTTP ${err.status}）` });
        throw err;
      }
      const summary = '结果未确认，请先刷新主号或核对审计记录，避免重复生成。';
      update({ state: 'verify', requestId, summary });
      throw new Error(summary);
    } finally {
      release();
    }
  }

  // ---------- Aliases ----------
  // Initial paint only. The normal load still rechecks the entry after mount
  // in case its lifetime or the live stream changed during navigation.
  peekAliases(params: AliasQuery) {
    if (!this.live || params.query || params.offset) return undefined;
    return this.aliases.peek<AliasPage>(aliasesUrl(params));
  }

  async listAliases(params: AliasQuery & {
    signal?: AbortSignal;
    requireTotal?: boolean;
    reuse?: boolean;
  } = {}): Promise<AliasPage> {
    const url = aliasesUrl(params);
    const read = (signal?: AbortSignal) => this.readAliases(url, params, signal);
    // Export, search and pagination bypass the short-lived return path.
    return params.reuse === undefined || params.query || params.offset
      ? read(params.signal)
      : this.aliases.load(url, this.live ? 4000 : 0, read, params.signal, !params.reuse);
  }

  private async readAliases(url: string, params: AliasQuery & { requireTotal?: boolean }, signal?: AbortSignal): Promise<AliasPage> {
    const requestLimit = params.limit ?? 50;
    const requestOffset = params.offset ?? 0;
    const raw = await this.requestJson<unknown>(url, { signal, listRoute: 'aliases' });
    const data = asRecord(this.unwrapData<unknown>(raw));
    const rawItems = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.aliases)
        ? data.aliases
        : [];
    const items = rawItems.map(normalizeAliasItem);
    const pag = asRecord(data.pagination);
    if (params.filter) {
      const filter = params.filter;
      if (!Array.isArray(data.items)) throw new Error('外部邮箱列表异常');
      const countsRec = asRecord(data.counts);
      const all = normalizeAliasCount(countsRec.all);
      const custom = normalizeAliasCount(countsRec.custom);
      const icloud = normalizeAliasCount(countsRec.icloud);
      const unread = normalizeAliasCount(countsRec.unread);
      if (all === null || custom === null || icloud === null || unread === null) {
        throw new Error('外部邮箱统计异常');
      }
      if (custom + icloud !== all || unread > all) throw new Error('外部邮箱统计异常');
      const counts: AliasCounts = { all, custom, icloud, unread };
      const limit = normalizeAliasCount(pag.limit);
      const offset = normalizeAliasCount(pag.offset);
      const total = normalizeAliasCount(pag.total);
      const hasMoreRaw = pickValue(pag, 'has_more', 'hasMore');
      if (
        limit === null ||
        offset === null ||
        total === null ||
        typeof hasMoreRaw !== 'boolean' ||
        limit !== requestLimit ||
        offset !== requestOffset ||
        total !== counts[filter]
      ) {
        throw new Error('外部邮箱分页异常');
      }
      const hasMore = offset + items.length < total;
      if (items.length !== Math.min(limit, Math.max(0, total - offset)) || hasMoreRaw !== hasMore) {
        throw new Error('外部邮箱分页异常');
      }
      const ids = new Set<number>();
      for (const item of items) {
        if (!Number.isSafeInteger(item.id) || item.id <= 0 || !item.address.trim() ||
            !Number.isSafeInteger(item.account_id) || item.account_id <= 0 || ids.has(item.id) ||
            (params.accountId != null && item.account_id !== params.accountId)) {
          throw new Error('外部邮箱列表异常');
        }
        ids.add(item.id);
        if (item.unread === undefined || (filter === 'unread' && item.unread === 0)) {
          throw new Error('外部邮箱未读统计异常');
        }
      }
      return {
        items,
        pagination: { limit, offset, total, has_more: hasMore },
        counts,
      };
    }
    const limit = pickNumber(pag, 'limit') ?? requestLimit;
    const offset = pickNumber(pag, 'offset') ?? requestOffset;
    const total = params.requireTotal
      ? normalizeAliasCount(pag.total)
      : pickNumber(pag, 'total') ?? items.length;
    if (total === null) throw new Error('外部邮箱总数异常');
    const hasMoreRaw = pickValue(pag, 'has_more', 'hasMore');
    const hasMore =
      typeof hasMoreRaw === 'boolean' ? hasMoreRaw : items.length > 0 && offset + items.length < total;
    return {
      items,
      pagination: { limit, offset, total, has_more: hasMore },
    };
  }

  async listAllAliases(params: {
    accountId?: number | null;
    query?: string;
    filter?: AliasFilter;
  } = {}): Promise<AliasItem[]> {
    const all: AliasItem[] = [];
    let offset = 0;
    const limit = 200;
    const seen = new Set<number>();
    let expectedTotal: number | undefined;
    for (let i = 0; i < 10000; i += 1) {
      const page = await this.listAliases({ ...params, limit, offset });
      if (params.filter) {
        expectedTotal ??= page.pagination.total;
        if (page.pagination.total !== expectedTotal) throw new Error('筛选结果已变化，请重新导出');
        for (const item of page.items) {
          if (seen.has(item.id)) throw new Error('筛选结果重复，请重新导出');
          seen.add(item.id);
        }
      }
      all.push(...page.items);
      if (!page.pagination.has_more || !page.items.length) {
        if (params.filter && all.length !== expectedTotal) throw new Error('筛选结果不完整，请重新导出');
        return all;
      }
      offset += page.items.length;
    }
    if (params.filter) throw new Error('筛选结果过多，请缩小范围');
    return all;
  }

  async createAlias(accountId: number, address: string, label = ''): Promise<AliasItem> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/aliases`,
      {
        method: 'POST',
        isWrite: true,
        invalidateDirectory: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: address.trim(), label: label.trim() }),
      }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    return normalizeAliasItem(data.alias ?? data);
  }

  async patchAlias(aliasId: number, body: { enabled?: boolean; label?: string }): Promise<void> {
    await this.requestJson(`${getApiBase()}/aliases/${encodeURIComponent(String(aliasId))}`, {
      method: 'PATCH',
      isWrite: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async deleteAlias(aliasId: number): Promise<void> {
    await this.requestJson(`${getApiBase()}/aliases/${encodeURIComponent(String(aliasId))}`, {
      method: 'DELETE',
      isWrite: true,
      invalidateDirectory: true,
    });
  }

  async rotateAliasCredential(aliasId: number, mode: 'key' | 'credentials' = 'key'): Promise<void> {
    const action = mode === 'credentials' ? 'rotate-credentials' : 'rotate-key';
    await this.requestJson(
      `${getApiBase()}/aliases/${encodeURIComponent(String(aliasId))}/${action}`,
      { method: 'POST', isWrite: true }
    );
  }

  // ---------- Mail Box (FastAPI) ----------
  getEventsUrl(address?: string): string {
    const base = `${getMailBoxBase()}/events`;
    const trimmed = address?.trim();
    return trimmed ? `${base}?address=${encodeURIComponent(trimmed)}` : `${base}?recent=1`;
  }

  getDocsUrl(): string {
    return `${getMailBoxBase()}/docs`;
  }

  getAdminBase(): string {
    return detectAdminBase();
  }

  async getArrivalTrend(signal?: AbortSignal): Promise<ArrivalTrend> {
    const { as_of, hourly, daily } = asRecord(await this.requestJson<unknown>(
      `${getMailBoxBase()}/arrival-trend`, { signal, cache: 'no-store' }
    ));
    const validBuckets = (values: unknown, length: number): values is number[] =>
      Array.isArray(values) && values.length === length &&
      values.every((value) => Number.isSafeInteger(value) && value >= 0);
    // Unix 秒，从 2000 年起，允许客户端时钟慢 5 分钟。
    if (
      typeof as_of !== 'number' || !Number.isSafeInteger(as_of) ||
      as_of < 946684800 || as_of > Date.now() / 1000 + 300 ||
      !validBuckets(hourly, 24) || !validBuckets(daily, 7)
    ) {
      throw new Error('收件趋势数据异常');
    }
    return { as_of, hourly, daily };
  }

  async listInbox(filter: InboxFilter, cursor: string | null, signal: AbortSignal, limit = HISTORY_SIZE, after?: string | null) {
    const query = historyQuery(filter, cursor, limit, after);
    const url = `${getMailBoxBase()}/inbox?${query}`;
    const read = async (subscriber: AbortSignal) => parseHistory(
      await this.requestJson<unknown>(url, {
        cache: 'no-store', signal: subscriber, listRoute: limit === HISTORY_SIZE && !after ? 'inbox' : undefined,
      }), filter, limit
    );
    // Arrival probes must run against a fresh snapshot. For ordinary pages
    // share only simultaneous reads, never retain headers after completion.
    return limit === 1 ? read(signal) : this.inboxReads.load(url, 0, read, signal);
  }

  async recentArrivals(signal: AbortSignal, target?: { aliasId: number; messageId: number }) {
    const query = target ? `?alias_id=${target.aliasId}&message_id=${target.messageId}` : '';
    return this.requestJson<unknown>(`${getMailBoxBase()}/recent-arrivals${query}`, {
      cache: 'no-store', signal, skipAuthCallback: true,
    });
  }

  async getUnreadSummary(signal?: AbortSignal): Promise<Record<string, UnreadEntry>> {
    const res = await this.requestJson<{ summary: Record<string, UnreadEntry> }>(
      `${getMailBoxBase()}/unread`, { signal, cache: 'no-store' }
    );
    return res?.summary || {};
  }

  async getViewLink(address: string): Promise<ShortLinkItem> {
    const res = await this.requestJson<ShortLinkItem>(
      `${getMailBoxBase()}/view-link?address=${encodeURIComponent(address)}`
    );
    return {
      ...res,
      short_view_url: res.short_view_url?.startsWith('http')
        ? res.short_view_url
        : `${window.location.origin}${res.short_view_path || ''}`,
      short_otp_url: res.short_otp_url?.startsWith('http')
        ? res.short_otp_url
        : `${window.location.origin}${res.short_otp_path || ''}`,
    };
  }

  async batchShortLinks(addresses: string[]): Promise<ShortLinksBatchResponse> {
    return this.requestJson<ShortLinksBatchResponse>(`${getMailBoxBase()}/short-links/batch`, {
      method: 'POST',
      isWrite: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ addresses }),
    });
  }

  async listMessages(
    address: string,
    options?: AbortSignal | number | { limit?: number; cursor?: string | null; signal?: AbortSignal }
  ): Promise<MailListResponse> {
    const opts =
      options instanceof AbortSignal
        ? { signal: options }
        : typeof options === 'number'
          ? { limit: options }
          : options || {};
    const qs = new URLSearchParams();
    qs.set('address', address);
    if (typeof opts.limit === 'number' && opts.limit > 0) {
      qs.set('limit', String(opts.limit));
    }
    if (typeof opts.cursor === 'string' && opts.cursor.length > 0) {
      qs.set('cursor', opts.cursor);
    }
    return this.requestJson<MailListResponse>(
      `${getMailBoxBase()}/messages?${qs.toString()}`,
      { signal: opts.signal }
    );
  }

  async provisionMaddyRelay(
    accountId: number,
    domain: string,
    localPart?: string
  ): Promise<MaddyRelayProvisionResponse> {
    const payload: Record<string, string> = { domain: domain.trim() };
    if (localPart?.trim()) payload.local_part = localPart.trim();
    const raw = await this.requestJson<unknown>(
      `${getMailBoxBase()}/accounts/${encodeURIComponent(String(accountId))}/maddy-relay/provision`,
      {
        method: 'POST',
        isWrite: true,
        invalidateDirectory: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    const address = pickString(data, 'address') ?? '';
    if (!address) {
      throw new ApiError('创建独立收件箱失败：服务未返回收件箱地址', 502, 'INVALID_RESPONSE');
    }
    const version = pickString(data, 'version');
    return {
      address,
      imap_host: pickString(data, 'imap_host', 'imapHost') ?? '',
      imap_port: pickNumber(data, 'imap_port', 'imapPort') ?? 0,
      status: pickString(data, 'status') ?? '',
      ...(version ? { version } : {}),
    };
  }

  async getMaddyRelayVerificationCode(
    accountId: number,
    opts?: { address?: string; version?: string }
  ): Promise<MaddyRelayVerificationCodeResponse> {
    const qs = new URLSearchParams();
    if (opts?.address?.trim()) qs.set('address', opts.address.trim());
    if (opts?.version?.trim()) qs.set('version', opts.version.trim());
    const q = qs.toString();
    const raw = await this.requestJson<unknown>(
      `${getMailBoxBase()}/accounts/${encodeURIComponent(String(accountId))}/maddy-relay/verification-code${q ? `?${q}` : ''}`
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    return {
      address: pickString(data, 'address') ?? '',
      found: pickBoolean(data, false, 'found'),
      code: pickString(data, 'code') ?? '',
      subject: pickString(data, 'subject') ?? '',
      received_at: pickString(data, 'received_at', 'receivedAt') ?? '',
    };
  }

  async bindMaddyRelay(
    accountId: number,
    payload?: { address?: string; version?: string }
  ): Promise<MaddyRelayBindResponse> {
    const raw = await this.requestJson<unknown>(
      `${getMailBoxBase()}/accounts/${encodeURIComponent(String(accountId))}/maddy-relay/bind`,
      {
        method: 'POST',
        isWrite: true,
        invalidateDirectory: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      }
    );
    const data = asRecord(this.unwrapData<unknown>(raw));
    return {
      bound: pickBoolean(data, false, 'bound'),
      account_id: pickNumber(data, 'account_id', 'accountId') ?? accountId,
      address: pickString(data, 'address') ?? '',
      imap_host: pickString(data, 'imap_host', 'imapHost') ?? '',
      imap_port: pickNumber(data, 'imap_port', 'imapPort') ?? 0,
    };
  }

  async getMessageDetail(
    msgId: number,
    address: string,
    options?: AbortSignal | { preview?: boolean; signal?: AbortSignal }
  ): Promise<MailDetail> {
    const opts = options instanceof AbortSignal ? { signal: options } : options || {};
    const qs = new URLSearchParams();
    qs.set('address', address);
    if (opts.preview) {
      qs.set('preview', '1');
    }
    return this.requestJson<MailDetail>(
      `${getMailBoxBase()}/messages/${encodeURIComponent(String(msgId))}?${qs.toString()}`,
      { signal: opts.signal }
    );
  }

  async markMessageRead(msgId: number, address: string, signal?: AbortSignal): Promise<void> {
    await this.requestJson<void>(
      `${getMailBoxBase()}/messages/${encodeURIComponent(String(msgId))}/read?address=${encodeURIComponent(address)}`,
      { method: 'POST', isWrite: true, signal }
    );
  }

  async markMessageUnread(msgId: number, address: string, signal?: AbortSignal): Promise<void> {
    await this.requestJson<void>(
      `${getMailBoxBase()}/messages/${encodeURIComponent(String(msgId))}/unread?address=${encodeURIComponent(address)}`,
      { method: 'POST', isWrite: true, signal }
    );
  }

  async getMessageHtml(msgId: number, address: string, signal?: AbortSignal): Promise<string> {
    const reqSeq = this.sessionSeq;
    const reqCsrf = this.csrfToken;
    const res = await fetch(
      `${getMailBoxBase()}/messages/${encodeURIComponent(String(msgId))}/html?address=${encodeURIComponent(address)}`,
      { signal, credentials: 'include', headers: { Accept: 'text/html' } }
    );
    if (res.status === 401) {
      this.handleUnauthorized(reqSeq, reqCsrf);
      throw new ApiError('登录已过期', 401);
    }
    if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
    return res.text();
  }

  async markHistoryRead(filter: InboxFilter, first: string, noticeIds: string[], signal: AbortSignal) {
    if (!first || filter.state === 'read') throw new Error('无效的已读范围');
    const result = await this.requestJson<{ changed: number; queued: number; notice_ids: string[] }>(
      `${getMailBoxBase()}/inbox/mark-all-read`,
      {
        method: 'POST', isWrite: true, signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: filter.scope, account_id: filter.accountId ?? 0, q: filter.q.trim(),
          first_cursor: first, notice_ids: noticeIds.slice(0, 100),
        }),
      }
    );
    if (!Number.isSafeInteger(result?.changed) || result.changed < 0 ||
        !Number.isSafeInteger(result.queued) || result.queued < 0 || !Array.isArray(result.notice_ids) ||
        result.notice_ids.some(id => !noticeIds.includes(id))) throw new Error('未能确认已读结果');
    return result;
  }

  async markAllRead(address: string): Promise<void> {
    await this.requestJson(
      `${getMailBoxBase()}/mark-all-read?address=${encodeURIComponent(address)}`,
      { method: 'POST', isWrite: true }
    );
  }

  async clearMessages(address: string, maxMessageId: number): Promise<void> {
    await this.requestJson(
      `${getMailBoxBase()}/messages?address=${encodeURIComponent(address)}&max_message_id=${encodeURIComponent(String(maxMessageId))}`,
      { method: 'DELETE', isWrite: true }
    );
  }

  async deleteMessage(msgId: number, address: string): Promise<void> {
    await this.requestJson(
      `${getMailBoxBase()}/messages/${encodeURIComponent(String(msgId))}?address=${encodeURIComponent(address)}`,
      { method: 'DELETE', isWrite: true }
    );
  }

  // ---------- Self-Use Vault ----------
  peekVault() {
    const cached = this.live ? this.vault.peek<VaultListResponse>('all') : undefined;
    if (!Array.isArray(cached?.items) || cached.items.length !== cached.total_vault_count) return undefined;
    return cached;
  }

  async listVault(params: { reuse?: boolean; accountId?: number | null; query?: string; signal?: AbortSignal } = {}): Promise<VaultListResponse> {
    const qs = new URLSearchParams();
    if (params.accountId) qs.set('account_id', String(params.accountId));
    if (params.query?.trim()) qs.set('query', params.query.trim());
    const q = qs.toString();
    const read = (signal?: AbortSignal) => this.requestJson<VaultListResponse>(
      getMailBoxBase() + '/vault' + (q ? '?' + q : ''), { signal, listRoute: 'vault' });
    return q ? read(params.signal)
      : this.vault.load('all', this.live ? 4000 : 0, read, params.signal, !params.reuse);
  }

  async addToVault(address: string, note = ''): Promise<void> {
    await this.requestJson(`${getMailBoxBase()}/vault`, {
      method: 'POST',
      isWrite: true,
      invalidateDirectory: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address, note: note.trim() }),
    });
  }

  async updateVaultNote(aliasId: number, note: string): Promise<void> {
    await this.requestJson(`${getMailBoxBase()}/vault/${encodeURIComponent(String(aliasId))}`, {
      method: 'PATCH',
      isWrite: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: note.trim() }),
    });
  }

  async removeFromVault(aliasId: number): Promise<void> {
    await this.requestJson(`${getMailBoxBase()}/vault/${encodeURIComponent(String(aliasId))}`, {
      method: 'DELETE',
      isWrite: true,
      invalidateDirectory: true,
    });
  }

  async purgeVaultedAlias(aliasId: number): Promise<void> {
    await this.requestJson(
      `${getMailBoxBase()}/vault/${encodeURIComponent(String(aliasId))}/alias`,
      { method: 'DELETE', isWrite: true, invalidateDirectory: true }
    );
  }

  async batchDeleteVault(aliasIds: number[]): Promise<VaultBatchDeleteResponse> {
    return this.requestJson<VaultBatchDeleteResponse>(`${getMailBoxBase()}/vault/batch-delete`, {
      method: 'POST',
      isWrite: true,
      invalidateDirectory: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias_ids: aliasIds }),
    });
  }

  // ---------- Domains ----------
  async listDomains(signal?: AbortSignal): Promise<DomainsResponse> {
    return directoryCache.load(
      'domains',
      DOMAINS_CACHE_TTL_MS,
      (fetchSignal) => this.fetchDomains(fetchSignal),
      signal
    );
  }

  private async fetchDomains(signal: AbortSignal): Promise<DomainsResponse> {
    const data = await this.requestJson<DomainsResponse>(`${getMailBoxBase()}/domains`, { signal });
    checkAccountResponse(data);
    if (!Array.isArray(data?.domains) ||
        (data.mail_host != null && typeof data.mail_host !== 'string')) {
      throw new Error('域名数据异常');
    }
    for (const entry of data.domains) {
      if (typeof entry?.domain !== 'string' || !entry.domain.trim() ||
          (entry.idle?.connected != null && typeof entry.idle.connected !== 'boolean') ||
          (entry.idle?.last_error != null && typeof entry.idle.last_error !== 'string') ||
          (entry.accounts != null && !Array.isArray(entry.accounts))) {
        throw new Error('域名数据异常');
      }
      entry.accounts ??= [];
      for (const account of entry.accounts) {
        if (!Number.isSafeInteger(account?.account_id) || account.account_id <= 0) {
          throw new Error('域名主号数据异常');
        }
        account.alias_count = normalizeAliasCount(account.alias_count);
      }
    }
    return data;
  }

  async checkDomainMx(domain: string): Promise<DomainCheckMxResponse> {
    return this.requestJson<DomainCheckMxResponse>(
      `${getMailBoxBase()}/domains/check-mx?domain=${encodeURIComponent(domain.trim())}`
    );
  }

  async createDomain(domain: string, name = ''): Promise<DomainCreateResponse> {
    return this.requestJson<DomainCreateResponse>(`${getMailBoxBase()}/domains`, {
      method: 'POST',
      isWrite: true,
      invalidateDirectory: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: domain.trim(), name: name.trim() }),
    });
  }

  // ---------- Audit ----------
  async listAudit(limit = 60, offset = 0, filters = new URLSearchParams(), signal?: AbortSignal) {
    const qs = new URLSearchParams(filters);
    qs.set('limit', String(limit));
    qs.set('offset', String(offset));
    const raw = await this.requestJson<unknown>(`${getApiBase()}/audit?${qs}`, { signal });
    const unwrapped = this.unwrapData<unknown>(raw);
    const dataRec = asRecord(unwrapped);
    const rawItems = Array.isArray(unwrapped)
      ? unwrapped
      : Array.isArray(dataRec.items)
        ? dataRec.items
        : Array.isArray(dataRec.audit_logs)
          ? dataRec.audit_logs
          : Array.isArray(dataRec.audit)
            ? dataRec.audit
            : Array.isArray(dataRec.logs)
              ? dataRec.logs
              : [];
    const items = rawItems.map(normalizeAuditEntry);
    const pag = asRecord(dataRec.pagination);
    const total = pickNumber(pag, 'total') ?? pickNumber(dataRec, 'total') ?? items.length;
    const hasMoreRaw =
      pickValue(pag, 'has_more', 'hasMore') ?? pickValue(dataRec, 'has_more', 'hasMore');
    return {
      items,
      serverFiltered: dataRec.filter_scope === 'all',
      pagination: {
        limit: pickNumber(pag, 'limit') ?? limit,
        offset: pickNumber(pag, 'offset') ?? offset,
        total,
        has_more: typeof hasMoreRaw === 'boolean' ? hasMoreRaw : offset + items.length < total,
      },
    };
  }

  // ---------- Logs ----------
  async listLogs(
    params: {
      level?: string;
      query?: string;
      accountId?: number | null;
      limit?: number;
      offset?: number;
      beforeId?: number | null;
      signal?: AbortSignal;
    } = {}
  ): Promise<LogsResponse> {
    const qs = new URLSearchParams();
    const level = (params.level || '').trim().toLowerCase();
    if (level && level !== 'all') qs.set('level', level);
    if (params.query?.trim()) qs.set('query', params.query.trim());
    if (params.accountId) qs.set('account_id', String(params.accountId));
    qs.set('limit', String(params.limit ?? 50));
    qs.set('offset', String(params.offset ?? 0));
    if (params.beforeId) qs.set('before_id', String(params.beforeId));
    const raw = await this.requestJson<unknown>(`${getApiBase()}/logs?${qs.toString()}`, { signal: params.signal });
    const unwrapped = this.unwrapData<unknown>(raw);
    const dataRec = asRecord(unwrapped);
    const rawItems = Array.isArray(unwrapped)
      ? unwrapped
      : Array.isArray(dataRec.items)
        ? dataRec.items
        : Array.isArray(dataRec.logs)
          ? dataRec.logs
          : Array.isArray(dataRec.entries)
            ? dataRec.entries
            : [];
    const items = rawItems.map((item, index) => normalizeLogEntry(item, index + 1));
    const pag = asRecord(dataRec.pagination);
    const offset = pickNumber(pag, 'offset') ?? params.offset ?? 0;
    const total = pickNumber(pag, 'total') ?? pickNumber(dataRec, 'total') ?? items.length;
    const hasMoreRaw =
      pickValue(pag, 'has_more', 'hasMore') ?? pickValue(dataRec, 'has_more', 'hasMore');
    return {
      items,
      pagination: {
        limit: pickNumber(pag, 'limit') ?? params.limit ?? 50,
        offset,
        total,
        has_more: typeof hasMoreRaw === 'boolean' ? hasMoreRaw : offset + items.length < total,
      },
    };
  }
}

export const api = new MailWebApi();
