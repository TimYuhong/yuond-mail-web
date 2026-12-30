export interface SessionInfo {
  admin?: {
    id?: number;
    username?: string;
  };
  csrf_token: string;
  expires_at?: string;
}

export interface Pagination {
  limit: number;
  offset: number;
  total: number;
  has_more: boolean;
}

export interface Account {
  id: number;
  name: string;
  email: string;
  mailbox_type?: 'icloud' | 'custom' | string;
  provider?: string;
  email_suffix?: string;
  imap_host?: string;
  imap_port?: number;
  imap_username?: string;
  enabled: boolean;
  last_sync_status: string;
  last_sync_error?: string;
  last_synced_at?: string | null;
  alias_count: number | null;
}

export interface AliasSyncProgress {
  active: boolean;
  source?: string;
  stage?: string;
  percentage?: number | null;
}

export interface AliasItem {
  id: number;
  account_id: number;
  account_email?: string;
  address: string;
  label: string;
  enabled: boolean;
  last_sync_status: string;
  last_sync_error?: string;
  last_synced_at?: string | null;
  last_accessed_at?: string | null;
  latest_received_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  api_key?: string;
  api_key_prefix?: string;
  imap_password?: string;
  client_id?: string;
  refresh_token?: string;
  credential_mode?: string;
  credential_version?: number;
  otp_url?: string;
  otp_url_path?: string;
  direct_link_path?: string;
  legacy_direct_link_path?: string;
  sync_progress?: AliasSyncProgress | null;
  unread?: number;
}

export type AliasFilter = 'all' | 'custom' | 'icloud' | 'unread';

export interface AliasCounts {
  all: number;
  custom: number;
  icloud: number;
  unread: number;
}

export interface AppleSessionInfo {
  status?: string;
  apple_id?: string;
  region?: 'global' | 'cn' | string;
  authenticated_at?: string | null;
  expires_at?: string | null;
  updated_at?: string;
}

export interface AppleAuthStartResponse {
  status?: string;
  challenge_id?: string;
  flow?: string;
  apple_session?: AppleSessionInfo | null;
}

export interface AutoCreationInfo {
  enabled: boolean;
  task_id?: string;
  target_count?: number;
  completed_count?: number;
  task_state?: string;
  status?: string;
  next_run_at?: string | null;
  planned_at?: string | null;
  planned_times?: string[];
  last_attempted_at?: string | null;
  last_created_at?: string | null;
  last_alias_address?: string;
  last_error?: string;
}

export interface AccountDetailResponse {
  account: Account;
  aliases: AliasItem[];
  account_vault_count?: number;
  sync_pending?: boolean;
  apple_session?: AppleSessionInfo | null;
  auto_creation?: AutoCreationInfo | null;
}

export interface AccountUpsertPayload {
  name: string;
  mailbox_type: 'icloud' | 'custom';
  email?: string;
  email_suffix?: string;
  imap_host: string;
  imap_port: number;
  imap_username: string;
  imap_password?: string;
  enabled?: boolean;
}

export type ArrivalTrend = {
  as_of: number;
  hourly: number[];
  daily: number[];
};

export interface UnreadEntry {
  total: number;
  unread: number;
}

export interface ShortLinkItem {
  address: string;
  short_code: string;
  short_view_path: string;
  short_otp_path: string;
  short_view_url: string;
  short_otp_url: string;
}

export interface ShortLinksBatchResponse {
  items: Record<string, ShortLinkItem>;
  skipped_vault_addresses: string[];
}

export interface MailListItem {
  id: number;
  subject: string;
  from: string;
  received_at: string;
  otp: string;
  content_state: string;
  unread: boolean;
}

export interface MailListResponse {
  alias_id: number;
  address: string;
  messages: MailListItem[];
  total_count: number;
  max_message_id: number;
  next_cursor?: string | null;
}

export interface MailAttachment {
  filename: string;
  content_type: string;
  size: number;
}

export interface MailDetail {
  id: number;
  alias_id: number;
  address: string;
  subject: string;
  from: string;
  to: string;
  received_at: string;
  otp: string;
  has_html: boolean;
  text: string;
  attachments: MailAttachment[];
  html_url: string;
  html?: string;
}

export interface VaultItem {
  id: number;
  alias_id: number;
  address: string;
  account_id: number;
  account_name: string;
  account_email: string;
  label: string;
  enabled: boolean;
  last_sync_status: string;
  last_synced_at: string;
  last_accessed_at: string;
  latest_received_at: string;
  note: string;
  created_at: number;
  short_code: string;
  short_view_url: string;
  short_otp_url: string;
  total: number;
  unread: number;
}

export interface VaultListResponse {
  items: VaultItem[];
  total_vault_count: number;
  account_vault_count: number;
  account_counts: Record<string, number>;
}

export interface VaultBatchDeleteResponse {
  ok: boolean;
  deleted_ids: number[];
  deleted_count: number;
  failed: Array<{ alias_id: number; status: number; message: string }>;
  skipped: number[];
}

export interface MxRecord {
  priority: number;
  exchange: string;
}

export interface DomainCheckMxResponse {
  domain: string;
  expected: string;
  records: MxRecord[];
  mx_ok: boolean;
  mx_status: string;
  error: string;
}

export interface DomainEntry {
  domain: string;
  in_maddy: boolean;
  accounts: Array<{
    account_id: number;
    name: string;
    email: string;
    alias_count: number | null;
    last_sync_status: string;
    enabled: boolean;
  }>;
  idle: {
    mailbox: string;
    connected: boolean;
    last_error: string;
  };
}

export interface DomainsResponse {
  domains: DomainEntry[];
  mail_host: string;
  helper_available: boolean;
}

export interface DomainCreateResponse {
  ok: boolean;
  domain: string;
  mailbox: string;
  account_id: number;
  already_existed: boolean;
  mx_ok: boolean;
  mx_records: MxRecord[];
  maddy_ok: boolean;
  account_ok: boolean;
  idle_triggered: boolean;
  mx_status: string;
}

export interface AuditEntry {
  id: number;
  username?: string;
  action?: string;
  resource_type?: string;
  resource_id?: string | number;
  result?: string;
  request_id?: string;
  created_at?: string;
}

export interface LogEntry {
  id: number;
  level?: string;
  message?: string;
  source?: string;
  account_id?: number | null;
  account_name?: string;
  account_email?: string;
  alias_id?: number | null;
  address?: string;
  request_id?: string;
  created_at?: string;
  attributes?: Record<string, unknown> | null;
}

export interface LogsResponse {
  items: LogEntry[];
  pagination: Pagination;
}

export interface NewMailEvent {
  recent?: unknown;
  trace?: unknown;
  type?: string;
  addresses?: string[];
  synced_accounts?: number[];
  exact?: boolean;
  message?: MailListItem;
}

export interface MaddyRelayProvisionResponse {
  address: string;
  imap_host: string;
  imap_port: number;
  status: string;
  version?: string;
}

export interface MaddyRelayVerificationCodeResponse {
  address: string;
  found: boolean;
  code: string;
  subject: string;
  received_at: string;
}

export interface MaddyRelayBindResponse {
  bound: boolean;
  account_id: number;
  address: string;
  imap_host: string;
  imap_port: number;
}
