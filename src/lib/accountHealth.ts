import { formatAccountDisplay, isCustomAccount, usesLocalRelay } from './format';
import type { Account, DomainEntry } from './types';

export type AccountFilter = 'all' | 'custom' | 'icloud' | 'attention';

export type AccountRowModel = {
  account: Account;
  name: string;
  custom: boolean;
  count: number | null;
  status: 'ok' | 'warning' | 'error' | 'disabled' | 'pending' | 'unknown';
  label: string;
  channel: string;
  issue: string;
  attention: boolean;
};

type DomainState = 'loading' | 'ready' | 'failed';
type Health = Pick<AccountRowModel, 'status' | 'label' | 'issue' | 'attention'>;

function getChannel(account: Account, custom: boolean, domain: DomainEntry | undefined, mailHost: string) {
  if (custom) {
    if (typeof domain?.idle?.connected === 'boolean' || domain?.in_maddy === true) return 'IMAP 监听';
    return domain?.in_maddy === false ? 'IMAP 中转' : '待确认';
  }
  const host = account.imap_host?.trim().toLowerCase();
  if (!host || !mailHost) return '待确认';
  return usesLocalRelay(account, mailHost) ? 'Maddy 转发' : 'iCloud 直连';
}

function getHealth(
  account: Account,
  custom: boolean,
  domain: DomainEntry | undefined,
  channel: string,
  domainState: DomainState
): Health {
  const error = account.last_sync_error?.trim();
  const confirming = error === 'APPLE_ALIAS_CONFIRMATION_PENDING' &&
    (!account.enabled || account.last_sync_status !== 'ok');
  if (!account.enabled) {
    if (confirming) {
      return {
        status: 'pending', label: '等待目录确认', attention: true,
        issue: 'Apple 确认邮箱目录前，暂不启用同步。',
      };
    }
    return { status: 'disabled', label: '已停用', issue: '', attention: false };
  }

  const connected = domainState === 'ready' ? domain?.idle?.connected : undefined;

  const syncFailed = account.last_sync_status === 'error' && !confirming;
  const issues: string[] = [];
  if (confirming) issues.push('正在等待 Apple 确认邮箱目录，确认后再同步。');
  if (syncFailed) {
    const reason = error || '请稍后重试。';
    issues.push(connected === false ? `最近同步失败，${reason}` : reason);
  }
  if (domainState === 'failed') issues.push('域名检查失败，暂时无法确认实时收件状态。');
  if (connected === false) {
    const detail = domain?.idle?.last_error?.trim();
    issues.push('新邮件可能延迟到达。');
    if (detail && detail !== error) issues.push(detail);
  }
  const issue = issues.join(' ');

  if (connected === false) {
    return { status: 'error', label: '监听已断开', attention: true, issue };
  }
  if (syncFailed) {
    return { status: 'error', label: '最近同步失败', issue, attention: true };
  }
  if (confirming) {
    return { status: 'pending', label: '等待目录确认', issue, attention: true };
  }
  if (domainState === 'failed') {
    return { status: 'warning', label: '检查失败', issue, attention: true };
  }
  if (domainState === 'loading') {
    return { status: 'unknown', label: '检查中', issue, attention: false };
  }
  if (channel === '待确认' || (custom && connected !== true && domain?.in_maddy)) {
    return {
      status: 'warning', label: '收件待确认', attention: true,
      issue: custom ? '暂未获取到域名的实时监听状态。' : '暂时无法确认 iCloud 的收件方式。',
    };
  }
  if (account.last_sync_status !== 'ok') {
    return { status: 'pending', label: '待同步', issue, attention: false };
  }
  if (!custom || connected === true) {
    return {
      status: 'ok', label: connected === true ? '收件正常' : '同步正常',
      issue, attention: false,
    };
  }
  return { status: 'unknown', label: '实时状态未知', issue, attention: false };
}

export function buildAccountRows(
  accounts: Account[],
  domains: DomainEntry[],
  mailHost: string,
  domainState: DomainState
): AccountRowModel[] {
  const byId = new Map<number, DomainEntry>();
  const byName = new Map<string, DomainEntry>();
  for (const domain of domains) {
    byName.set(domain.domain.trim().toLowerCase(), domain);
    for (const item of domain.accounts ?? []) byId.set(item.account_id, domain);
  }
  const host = mailHost.trim().toLowerCase();
  return accounts.map((account) => {
    const custom = isCustomAccount(account);
    const suffix = (account.email_suffix?.trim() || account.email.replace(/^custom@/, ''))
      .trim().replace(/^@/, '').toLowerCase();
    const domain = byId.get(account.id) ?? (custom ? byName.get(suffix) : undefined);
    const channel = getChannel(account, custom, domain, host);
    return {
      account,
      name: formatAccountDisplay(account),
      custom,
      count: account.alias_count,
      channel,
      ...getHealth(account, custom, domain, channel, domainState),
    };
  });
}
