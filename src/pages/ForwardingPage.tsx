import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Inbox, Layers, Send, Server } from 'lucide-react';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { ConsoleRefresh } from '@/components/ConsoleRefresh';
import { AccountCard, useAccountCards } from '../components/AccountCard';
import { ConsoleStats } from '../components/ConsoleStats';
import { ConsoleSearch } from '../components/ConsoleSearch';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { StatusDot } from '../components/MailBadges';
import { useLazyModals } from '../hooks/useLazyModals';
import type { Account } from '../lib/types';
import { PageTopbar } from '../context/TopbarContext';
import { useAccountFilters } from '../hooks/useAccountFilters';
import { useAccountsReturnPosition } from '../hooks/useReturnPosition';
import { useAccounts } from '../hooks/useAccounts';
import { formatAccountDisplay, isCustomAccount, maskedRelayTarget, usesLocalRelay } from '../lib/format';
import './console-layout.css';

const loaders = { relay: () => import('../components/MaddyRelayModal').then(m => m.MaddyRelayModal) };
const channels = [
  { value: 'all', label: '全部主号', Icon: Layers },
  { value: 'relay', label: 'Maddy 转发', Icon: Send },
  { value: 'direct', label: '直接收取', Icon: Inbox },
] as const;
const channelValues = channels.map(option => option.value);
type Channel = (typeof channels)[number]['value'];

export function ForwardingPage() {
  const { accounts, mailHost, loading, refreshing, refresh, listError, domainState } = useAccounts();
  const { query, filter: channel, updateFilters } = useAccountFilters(channelValues);
  const [target, setTarget] = useState<Account>();
  const modals = useLazyModals(loaders);
  const cards = useAccountCards();
  const configure = (account: Account) => {
    void modals.open('relay', 'card-relay', { beforeOpen: () => setTarget(account), toastOnSlow: true });
  };
  const pending = loading || domainState === 'loading';
  const ready = !pending && domainState === 'ready' && !!mailHost.trim() && !listError;
  useAccountsReturnPosition(!pending);
  const keyword = query.trim().toLowerCase();
  const accountsInScope = accounts.filter(a => !isCustomAccount(a));
  const rows = accountsInScope.filter(a => !keyword ||
    [formatAccountDisplay(a), a.email].some(field => field?.toLowerCase().includes(keyword)));
  const groups = {
    all: rows,
    relay: rows.filter(a => usesLocalRelay(a, mailHost)),
    direct: rows.filter(a => a.imap_host?.trim() && !usesLocalRelay(a, mailHost)),
  };
  const visible = groups[channel];
  const filtered = channel !== 'all' || !!keyword;

  return (
    <BlurFade className="console-flush-page @container">
      <PageTopbar title="转发设置" flush badge={<span className="console-topbar-count">iCloud</span>} actions={
        <ConsoleRefresh label="刷新转发设置" busy={refreshing} onClick={refresh} />
      } />
      <section className="op-toolbar-strip flex flex-wrap items-center gap-2" aria-label="iCloud 收件方式">
        <ConsoleStats<Channel> label="按收件方式筛选" controls="forwarding-list" value={channel} onChange={value => updateFilters(query, value)}
          options={channels.map(option => ({ ...option, count: ready ? groups[option.value].length : '—' }))} />
        <div className="flex min-w-0 flex-auto items-center justify-between gap-2">
          <ConsoleSearch className="flex-1 @2xl:max-w-[340px]" label="搜索转发主号" placeholder="搜索主号名称或邮箱…" value={query}
            onChange={q => updateFilters(q, channel)} onClear={() => updateFilters('', channel)} />
          <Link className="inline-flex min-h-[var(--console-action-height)] shrink-0 items-center gap-1 text-xs text-[var(--op-accent)] hover:underline" to="/accounts">
            管理自建域名<ArrowUpRight size={14} />
          </Link>
        </div>
      </section>
      <section id="forwarding-list" className="account-list forwarding-cards min-w-0 flex-1" aria-label="主号转发配置" aria-busy={pending || refreshing}>
        {pending ? <p role="status" className="p-5 text-sm">正在读取转发设置…</p> : !ready ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 p-5 text-sm text-[var(--op-status-warn-text)]">
            {listError || domainState === 'failed' ? '暂时无法确认转发配置' : '尚未配置本机收件服务'}
            <Button size="sm" variant="outline" className="console-tool-button" onClick={refresh} disabled={refreshing}>重试</Button>
          </div>
        ) : visible.length === 0 ? <ConsoleEmptyState icon={<Send />} title={filtered ? '没有符合条件的主号' : '暂无 iCloud 主号'}
          actions={filtered ? <Button size="sm" variant="outline" className="console-tool-button" onClick={() => updateFilters('', 'all')}>清空筛选</Button> :
            <Button asChild size="sm"><Link to="/accounts">前往主号管理</Link></Button>} /> :
          <div className="account-list-grid">
            {visible.map(account => (
              <ForwardingCard key={account.id} account={account} mailHost={mailHost} cards={cards} onConfigure={configure} />
            ))}
          </div>}
      </section>
      <footer className="op-table-footer text-xs leading-5 text-[var(--op-text-3)]" role="status">
        {ready && `显示 ${visible.length} / ${accountsInScope.length} 个主号 · `}收件方式依据 IMAP 配置判断，实际投递请在收件箱确认。
      </footer>
      {target && modals.loaded.relay && <modals.loaded.relay open={modals.openKey === 'relay'} accountId={target.id} accountEmail={target.email}
        boundTarget={usesLocalRelay(target, mailHost) ? target.imap_username || '已配置' : undefined}
        onOpenChange={open => modals.onOpenChange('relay', open)} onBound={refresh} />}
    </BlurFade>
  );
}

interface ForwardingCardProps {
  account: Account;
  mailHost: string;
  cards: ReturnType<typeof useAccountCards>;
  onConfigure: (account: Account) => void;
}

export function ForwardingCard({ account, mailHost, cards, onConfigure }: ForwardingCardProps) {
  const name = formatAccountDisplay(account);
  const relay = usesLocalRelay(account, mailHost);
  const host = account.imap_host?.trim();
  const mode = relay ? 'Maddy 转发' : host ? '直接收取' : '待确认';
  const action = relay ? '查看配置' : '配置转发';
  const Icon = relay ? Send : Server;
  return (
    <AccountCard
      {...cards}
      id={account.id}
      name={name}
      secondary={account.email && account.email !== name ? account.email : `主号 #${account.id}`}
      status={account.enabled ? undefined : 'disabled'}
      badge={
        <StatusDot pill tone={!account.enabled ? 'muted' : relay ? 'ok' : host ? 'muted' : 'warn'}
          label={account.enabled ? mode : `已停用 · ${mode}`} />
      }
      actions={
        <Button type="button" size="sm" variant="outline" onClick={() => onConfigure(account)}
          className="console-tool-button" aria-label={`${action} · ${name}`}>{action}</Button>
      }
    >
      <div className="op-card-recessed flex min-w-0 items-center gap-2.5 px-3 py-2.5 text-[var(--op-text-3)]">
        <Icon className="size-4 shrink-0" strokeWidth={1.7} aria-hidden="true" />
        <div className="min-w-0 space-y-0.5">
          <div className="text-xs">{relay ? '转发至' : 'IMAP 服务器'}</div>
          <bdi className="block text-[13px] font-medium text-[var(--op-text-1)] [overflow-wrap:anywhere]">
            {relay ? maskedRelayTarget(account.imap_username) : host || '未提供 IMAP 主机'}
          </bdi>
        </div>
      </div>
    </AccountCard>
  );
}
