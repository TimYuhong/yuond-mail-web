import { detectAdminBase, getApiBase, getMailBoxBase } from './runtime';
import type {
  Account,
  AccountDetailResponse,
  AccountUpsertPayload,
  AliasItem,
  AuditEntry,
  DomainCheckMxResponse,
  DomainCreateResponse,
  DomainsResponse,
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
    opts: RequestInit & { isWrite?: boolean; skipAuthCallback?: boolean } = {}
  ): Promise<T> {
    const { isWrite = false, skipAuthCallback = false, headers: customHeaders, ...rest } = opts;
    const res = await fetch(url, {
      ...rest,
      credentials: 'include',
      headers: this.buildHeaders((customHeaders as Record<string, string>) || {}, isWrite),
    });
    if (res.status === 204) return undefined as T;

    const text = await res.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }

    if (!res.ok) {
      if (res.status === 401 && !skipAuthCallback && this.onUnauthorized) {
        this.onUnauthorized();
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
    const csrfRaw = await this.requestJson<unknown>(`${getApiBase()}/auth/csrf`, {
      skipAuthCallback: true,
    });
    const csrfData = this.unwrapData<{ csrf_token?: string }>(csrfRaw);
    const loginCsrf = csrfData?.csrf_token || '';
    this.csrfToken = loginCsrf;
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
    this.csrfToken = session?.csrf_token || '';
    return session;
  }

  async getSession(skipAuthCallback = false): Promise<SessionInfo> {
    const raw = await this.requestJson<unknown>(`${getApiBase()}/auth/session`, {
      skipAuthCallback,
    });
    const session = this.unwrapData<SessionInfo>(raw);
    if (session?.csrf_token) {
      this.csrfToken = session.csrf_token;
    }
    return session;
  }

  async logout(): Promise<void> {
    try {
      await this.requestJson(`${getApiBase()}/auth/logout`, {
        method: 'POST',
        isWrite: true,
        skipAuthCallback: true,
      });
    } finally {
      this.csrfToken = '';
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
  async listAccounts(): Promise<Account[]> {
    const raw = await this.requestJson<unknown>(`${getApiBase()}/accounts?limit=200&offset=0`);
    const data = this.unwrapData<{ items?: Account[]; accounts?: Account[] }>(raw);
    return Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.accounts)
        ? data.accounts
        : [];
  }

  async getAccountDetail(accountId: number): Promise<AccountDetailResponse> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}`
    );
    const data = this.unwrapData<AccountDetailResponse>(raw);
    return {
      account: data.account,
      aliases: Array.isArray(data.aliases) ? data.aliases : [],
      sync_pending: data.sync_pending,
      apple_session: data.apple_session,
      auto_creation: data.auto_creation,
    };
  }

  async createAccount(payload: AccountUpsertPayload): Promise<Account> {
    const raw = await this.requestJson<unknown>(`${getApiBase()}/accounts`, {
      method: 'POST',
      isWrite: true,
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
    });
  }

  async syncAccount(accountId: number): Promise<void> {
    await this.requestJson(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/sync`,
      { method: 'POST', isWrite: true }
    );
  }

  async startAppleAuth(accountId: number, password: string): Promise<{ status?: string; challenge_id?: string }> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/apple-auth`,
      {
        method: 'POST',
        isWrite: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      }
    );
    return this.unwrapData<{ status?: string; challenge_id?: string }>(raw);
  }

  async verifyAppleAuth(accountId: number, code: string, challengeId = ''): Promise<{ status?: string }> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/apple-auth/verify`,
      {
        method: 'POST',
        isWrite: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code.trim(), ...(challengeId ? { challenge_id: challengeId } : {}) }),
      }
    );
    return this.unwrapData<{ status?: string }>(raw);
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
      { method: 'POST', isWrite: true }
    );
    const data = this.unwrapData<{ summary?: { total?: number; created_count?: number } }>(raw);
    return data?.summary || {};
  }

  async createRandomAliases(accountId: number, count: number): Promise<number> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/aliases/random`,
      {
        method: 'POST',
        isWrite: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count }),
      }
    );
    const data = this.unwrapData<{ created?: unknown[]; items?: unknown[]; count?: number }>(raw);
    if (Array.isArray(data?.created)) return data.created.length;
    if (Array.isArray(data?.items)) return data.items.length;
    return Number(data?.count || count);
  }

  // ---------- Aliases ----------
  async listAliases(params: {
    accountId?: number | null;
    query?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ items: AliasItem[]; pagination: Pagination }> {
    const qs = new URLSearchParams();
    qs.set('limit', String(params.limit ?? 50));
    qs.set('offset', String(params.offset ?? 0));
    if (params.accountId) qs.set('account_id', String(params.accountId));
    if (params.query?.trim()) qs.set('query', params.query.trim());
    const raw = await this.requestJson<unknown>(`${getApiBase()}/aliases?${qs.toString()}`);
    const data = this.unwrapData<{
      items?: AliasItem[];
      aliases?: AliasItem[];
      pagination?: Pagination;
    }>(raw);
    const items = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.aliases)
        ? data.aliases
        : [];
    return {
      items,
      pagination: data?.pagination || {
        limit: params.limit ?? 50,
        offset: params.offset ?? 0,
        total: items.length,
        has_more: false,
      },
    };
  }

  async listAllAliases(params: { accountId?: number | null; query?: string } = {}): Promise<AliasItem[]> {
    const all: AliasItem[] = [];
    let offset = 0;
    const limit = 200;
    for (let i = 0; i < 100; i += 1) {
      const page = await this.listAliases({ ...params, limit, offset });
      all.push(...page.items);
      if (!page.pagination.has_more || page.items.length === 0) break;
      offset += page.items.length;
    }
    return all;
  }

  async createAlias(accountId: number, address: string, label = ''): Promise<AliasItem> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/accounts/${encodeURIComponent(String(accountId))}/aliases`,
      {
        method: 'POST',
        isWrite: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: address.trim(), label: label.trim() }),
      }
    );
    const data = this.unwrapData<{ alias?: AliasItem } & AliasItem>(raw);
    return data?.alias || data;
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
  getEventsUrl(): string {
    return `${getMailBoxBase()}/events`;
  }

  getDocsUrl(): string {
    return `${getMailBoxBase()}/docs`;
  }

  getAdminBase(): string {
    return detectAdminBase();
  }

  async getUnreadSummary(): Promise<Record<string, UnreadEntry>> {
    const res = await this.requestJson<{ summary: Record<string, UnreadEntry> }>(
      `${getMailBoxBase()}/unread`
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

  async listMessages(address: string): Promise<MailListResponse> {
    return this.requestJson<MailListResponse>(
      `${getMailBoxBase()}/messages?address=${encodeURIComponent(address)}`
    );
  }

  async getMessageDetail(msgId: number, address: string): Promise<MailDetail> {
    return this.requestJson<MailDetail>(
      `${getMailBoxBase()}/messages/${encodeURIComponent(String(msgId))}?address=${encodeURIComponent(address)}`
    );
  }

  async getMessageHtml(msgId: number, address: string): Promise<string> {
    const res = await fetch(
      `${getMailBoxBase()}/messages/${encodeURIComponent(String(msgId))}/html?address=${encodeURIComponent(address)}`,
      { credentials: 'include', headers: { Accept: 'text/html' } }
    );
    if (res.status === 401 && this.onUnauthorized) {
      this.onUnauthorized();
      throw new ApiError('登录已过期', 401);
    }
    if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
    return res.text();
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
  async listVault(params: { accountId?: number | null; query?: string } = {}): Promise<VaultListResponse> {
    const qs = new URLSearchParams();
    if (params.accountId) qs.set('account_id', String(params.accountId));
    if (params.query?.trim()) qs.set('query', params.query.trim());
    const q = qs.toString();
    return this.requestJson<VaultListResponse>(`${getMailBoxBase()}/vault${q ? `?${q}` : ''}`);
  }

  async addToVault(address: string, note = ''): Promise<void> {
    await this.requestJson(`${getMailBoxBase()}/vault`, {
      method: 'POST',
      isWrite: true,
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
    });
  }

  async purgeVaultedAlias(aliasId: number): Promise<void> {
    await this.requestJson(
      `${getMailBoxBase()}/vault/${encodeURIComponent(String(aliasId))}/alias`,
      { method: 'DELETE', isWrite: true }
    );
  }

  async batchDeleteVault(aliasIds: number[]): Promise<VaultBatchDeleteResponse> {
    return this.requestJson<VaultBatchDeleteResponse>(`${getMailBoxBase()}/vault/batch-delete`, {
      method: 'POST',
      isWrite: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias_ids: aliasIds }),
    });
  }

  // ---------- Domains ----------
  async listDomains(): Promise<DomainsResponse> {
    return this.requestJson<DomainsResponse>(`${getMailBoxBase()}/domains`);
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: domain.trim(), name: name.trim() }),
    });
  }

  // ---------- Audit ----------
  async listAudit(limit = 60, offset = 0): Promise<{ items: AuditEntry[]; pagination: Pagination }> {
    const raw = await this.requestJson<unknown>(
      `${getApiBase()}/audit?limit=${limit}&offset=${offset}`
    );
    const data = this.unwrapData<{
      items?: AuditEntry[];
      audit?: AuditEntry[];
      audit_logs?: AuditEntry[];
      logs?: AuditEntry[];
      pagination?: Pagination;
    }>(raw);
    const items = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.audit_logs)
        ? data.audit_logs
        : Array.isArray(data?.audit)
          ? data.audit
          : Array.isArray(data?.logs)
            ? data.logs
            : [];
    return {
      items,
      pagination: data?.pagination || { limit, offset, total: items.length, has_more: false },
    };
  }
}

export const api = new MailWebApi();
