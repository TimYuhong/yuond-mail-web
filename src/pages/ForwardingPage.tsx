import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Inbox, Layers, RefreshCw, Send } from 'lucide-react';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { AccountMark } from '../components/AccountMark';
import { ConsoleStats } from '../components/ConsoleStats';
import { ConsoleSearch } from '../components/ConsoleSearch';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { StatusDot } from '../components/MailBadges';
import { useLazyModals } from '../hooks/useLazyModals';
import type { Account } from '../lib/types';
import { PageTopbar } from '../context/TopbarContext';
import { useAccounts } from '../hooks/useAccounts';
import { formatAccountDisplay, isCustomAccount, maskedRelayTarget, usesLocalRelay } from '../lib/format';
import './console-layout.css';

const loaders = { relay: () => import('../components/MaddyRelayModal').then(m => m.MaddyRelayModal) };
const channels = [
  { value: 'all', label: '全部主号', Icon: Layers },
  { value: 'relay', label: 'Maddy 转发', Icon: Send },
  { value: 'direct', label: '直接收取', Icon: Inbox },
] as const;
type Channel = (typeof channels)[number]['value'];

export function ForwardingPage() {
  const { accounts, mailHost, loading, refreshing, refresh, listError, domainState } = useAccounts();
  const [channel, setChannel] = useState<Channel>('all');
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<Account>();
  const modals = useLazyModals(loaders);
  const configure = (account: Account) => {
    void modals.open('relay', 'card-relay', { beforeOpen: () => setTarget(account), toastOnSlow: true });
  };
  const pending = loading || domainState === 'loading';
  const ready = !pending && domainState === 'ready' && !!mailHost.trim() && !listError;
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
        <Button size="sm" variant="outline" onClick={refresh} disabled={refreshing}>
          <RefreshCw className={refreshing ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />刷新
        </Button>
      } />
      <section className="op-toolbar-strip" aria-label="iCloud 收件方式">
        <ConsoleStats<Channel> label="按收件方式筛选" controls="forwarding-list" value={channel} onChange={setChannel}
          options={channels.map(option => ({ ...option, count: ready ? groups[option.value].length : '—' }))} />
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex min-w-0 flex-auto items-center @2xl:max-w-[340px]">
            <ConsoleSearch label="搜索转发主号" placeholder="搜索主号名称或邮箱…" value={query}
              onChange={setQuery} onClear={() => setQuery('')} />
          </div>
          <Link className="inline-flex items-center gap-1 text-xs text-[var(--op-accent)] hover:underline" to="/accounts">
            管理自建域名<ArrowUpRight size={14} />
          </Link>
        </div>
      </section>
      <section id="forwarding-list" className="console-flush-table" aria-label="主号转发配置" aria-busy={refreshing}>
        {pending ? <p role="status" className="p-5 text-sm">正在读取转发设置…</p> : !ready ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 p-5 text-sm text-[var(--op-status-warn-text)]">
            {listError || domainState === 'failed' ? '暂时无法确认转发配置' : '尚未配置本机收件服务'}
            <Button size="xs" variant="outline" onClick={refresh} disabled={refreshing}>重试</Button>
          </div>
        ) : visible.length === 0 ? <ConsoleEmptyState icon={<Send />} title={filtered ? '没有符合条件的主号' : '暂无 iCloud 主号'}
          actions={filtered ? <Button size="xs" variant="outline" onClick={() => { setChannel('all'); setQuery(''); }}>清空筛选</Button> :
            <Button asChild size="sm"><Link to="/accounts">前往主号管理</Link></Button>} /> :
          visible.map(a => {
            const name = formatAccountDisplay(a);
            const relay = usesLocalRelay(a, mailHost);
            const known = !!a.imap_host?.trim();
            const action = relay ? '查看配置' : '配置转发';
            return (
              <div key={a.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-[var(--op-border-subtle)] px-3 py-4 sm:px-5 @2xl:grid-cols-[1.25fr_1fr_auto]">
                <Link to={`/accounts/${a.id}`} className="col-span-2 flex min-w-0 items-center gap-3 @2xl:col-span-1">
                  <AccountMark name={name} custom={false} />
                  <span className="min-w-0 text-[13px] font-semibold">
                    <span className="block truncate hover:underline" title={name}>{name}</span>
                    {a.email !== name && <span className="block truncate text-xs font-normal text-[var(--op-text-3)]" title={a.email}>{a.email}</span>}
                  </span>
                </Link>
                <div className="grid min-w-0 justify-items-start gap-1">
                  <StatusDot pill tone={!a.enabled ? 'muted' : relay ? 'ok' : known ? 'muted' : 'warn'}
                    label={(!a.enabled ? '已停用 · ' : '') + (relay ? 'Maddy 转发' : known ? '直接收取' : '待确认')} />
                  <span className="max-w-full truncate text-xs text-[var(--op-text-3)]">
                    {relay ? maskedRelayTarget(a.imap_username) : a.imap_host?.trim() || '未提供 IMAP 主机'}
                  </span>
                </div>
                <Button size="sm" variant="outline" onClick={() => configure(a)} aria-label={`${action} · ${name}`}>{action}</Button>
              </div>
            );
          })}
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
