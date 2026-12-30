import { modalLoaders } from '../lib/modalLoaders';
import { useListTransition } from '@/hooks/useListTransition';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Inbox, Layers, Send, Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConsoleRefresh } from '@/components/ConsoleRefresh';
import { AccountCard, AccountCardSkeletons, useAccountCards } from '../components/AccountCard';
import { ConsoleStats } from '../components/ConsoleStats';
import { ConsoleSearch } from '../components/ConsoleSearch';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { useLazyModals } from '../hooks/useLazyModals';
import type { Account } from '../lib/types';
import { PageTopbar } from '../context/TopbarContext';
import { useAccountFilters } from '../hooks/useAccountFilters';
import { useAccountGridRows } from '../hooks/useReturnPosition';
import { useAccounts } from '../hooks/useAccounts';
import { formatAccountDisplay, isCustomAccount, maskedRelayTarget, usesLocalRelay } from '../lib/format';
import './console-layout.css';
import './list-panel.css';
import './accounts-r51.css';
import '../components/account-toolbar.css';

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
  const modals = useLazyModals(modalLoaders);
  const cards = useAccountCards();
  const { open } = modals;
  const configure = useCallback((account: Account) => {
    void open('relay', 'card-relay', { beforeOpen: () => setTarget(account), toastOnSlow: true });
  }, [open]);
  const pending = loading || domainState === 'loading';
  const ready = !pending && domainState === 'ready' && !!mailHost.trim() && !listError;
  const keyword = query.trim().toLowerCase();
  const accountsInScope = useMemo(() => accounts.filter(a => !isCustomAccount(a)), [accounts]);
  const groups = useMemo(() => {
    const result: Record<Channel, Account[]> = { all: [], relay: [], direct: [] };
    for (const account of accountsInScope) {
      result.all.push(account);
      if (usesLocalRelay(account, mailHost)) result.relay.push(account);
      else if (account.imap_host?.trim()) result.direct.push(account);
    }
    return result;
  }, [accountsInScope, mailHost]);
  const visible = useMemo(() => !keyword ? groups[channel] : groups[channel].filter(account =>
    [formatAccountDisplay(account), account.email].some(field => field?.toLowerCase().includes(keyword))
  ), [groups, channel, keyword]);
  const gridRows = useAccountGridRows(visible, ready);
  const panel = useRef<HTMLElement>(null);
  useListTransition(panel, ready ? channel : null);
  const filtered = channel !== 'all' || !!keyword;

  return (
    <div className="console-flush-page console-list-page console-accounts-scope">
      <PageTopbar title="转发设置" flush badge={<span className="console-topbar-count">iCloud</span>} actions={
        <ConsoleRefresh label="刷新转发设置" busy={refreshing} onClick={refresh} />
      } />
      <section className="acct-tb-controls" aria-label="iCloud 收件方式">
        <ConsoleStats<Channel> label="按收件方式筛选" controls="forwarding-list" value={channel} onChange={value => updateFilters(query, value)}
          options={channels.map(option => ({ ...option, count: ready ? groups[option.value].length : '—' }))} />
        <div className="acct-tb-forward">
          <ConsoleSearch className="acct-tb-search" type="search" label="搜索转发主号" placeholder="搜索主号或邮箱" value={query}
            onChange={q => updateFilters(q, channel)} onClear={() => updateFilters('', channel)} />
          <Link className="inline-flex min-h-[var(--console-action-height)] shrink-0 items-center gap-1 text-[13px] text-[var(--op-accent)] hover:underline" to="/accounts?filter=custom">
            管理自建域名<ArrowUpRight size={14} />
          </Link>
        </div>
      </section>
      <section ref={panel} id="forwarding-list" className="account-list min-w-0" aria-label="主号转发配置" aria-busy={pending || refreshing}>
        {pending ? <AccountCardSkeletons label="正在读取转发设置…" /> : !ready ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 p-5 text-sm text-[var(--op-status-warn-text)]">
            {listError || domainState === 'failed' ? '暂时无法确认转发配置' : '尚未配置本机收件服务'}
            <Button size="sm" variant="outline" className="console-tool-button" onClick={refresh} disabled={refreshing}>重试</Button>
          </div>
        ) : visible.length === 0 ? <ConsoleEmptyState icon={<Send />} title={filtered ? '没有符合条件的主号' : '暂无 iCloud 主号'}
          actions={filtered ? <Button size="sm" variant="outline" className="console-tool-button" onClick={() => updateFilters('', 'all')}>清空筛选</Button> :
            <Button asChild size="sm"><Link to="/accounts">前往主号管理</Link></Button>} /> :
          <div className="account-list-grid">
            {gridRows.map(account => (
              <ForwardingCard key={account.id} account={account} mailHost={mailHost} cards={cards} onConfigure={configure} />
            ))}
          </div>}
      </section>
      {ready && visible.length > 0 && (
        <p className="text-[13px] leading-5 text-[var(--op-text-3)]" role="status">
          {filtered && <span>匹配 {visible.length} 个，共 {accountsInScope.length} 个主号 · </span>}
          收件方式按 IMAP 配置判断。
        </p>
      )}
      {target && modals.loaded.relay && <modals.loaded.relay open={modals.openKey === 'relay'} accountId={target.id} accountEmail={target.email}
        boundTarget={usesLocalRelay(target, mailHost) ? target.imap_username || '已配置' : undefined}
        onOpenChange={open => modals.onOpenChange('relay', open)} onBound={refresh} />}
    </div>
  );
}

interface ForwardingCardProps {
  account: Account;
  mailHost: string;
  cards: ReturnType<typeof useAccountCards>;
  onConfigure: (account: Account) => void;
}

export const ForwardingCard = memo(function ForwardingCard({ account, mailHost, cards, onConfigure }: ForwardingCardProps) {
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
      secondary={account.email?.trim().toLowerCase() !== name.toLowerCase() ? account.email?.trim() : undefined}
      status={!account.enabled ? 'disabled' : host ? undefined : 'warning'}
      tone={!account.enabled ? 'muted' : relay ? 'ok' : host ? 'muted' : 'warn'}
      label={account.enabled ? mode : `已停用 · ${mode}`}
      relay={{ label: action, description: `${action} · ${name}`, onClick: () => onConfigure(account) }}
    >
      <div className="account-list-metrics account-forward-target">
        <Icon aria-hidden="true" />
        <span className="sr-only">{relay ? '转发至' : 'IMAP 服务器'}</span>
        <bdi>{relay ? maskedRelayTarget(account.imap_username) : host || '未提供 IMAP 主机'}</bdi>
      </div>
    </AccountCard>
  );
});
