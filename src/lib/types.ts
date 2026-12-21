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
  alias_count: number;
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
  credential_mode?: string;
  otp_url?: string;
  otp_url_path?: string;
}

export interface AppleSessionInfo {
  status?: string;
  expires_at?: string;
  updated_at?: string;
}

export interface AutoCreationInfo {
  enabled: boolean;
  target_count?: number;
  status?: string;
}

export interface AccountDetailResponse {
  account: Account;
  aliases: AliasItem[];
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
    alias_count: number;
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
  actor?: string;
  actor_type?: string;
  action?: string;
  target_type?: string;
  target_id?: string | number;
  status?: string;
  message?: string;
  ip?: string;
  created_at?: string;
}

export interface NewMailEvent {
  type?: string;
  addresses?: string[];
  synced_accounts?: number[];
  exact?: boolean;
}
