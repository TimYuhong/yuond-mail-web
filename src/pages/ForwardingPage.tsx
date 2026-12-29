import { useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, Send } from 'lucide-react';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { AccountMark } from '../components/AccountMark';
import { ConsoleFilter } from '../components/ConsoleFilter';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { StatusDot } from '../components/MailBadges';
import { useLazyModals } from '../hooks/useLazyModals';
import type { Account } from '../lib/types';
import { PageTopbar } from '../context/TopbarContext';
import { useAccounts } from '../hooks/useAccounts';
import { formatAccountDisplay, isCustomAccount, usesLocalRelay } from '../lib/format';
import './console-layout.css';

const loaders = { relay: () => import('../components/MaddyRelayModal').then(m => m.MaddyRelayModal) };

type Channel = 'all' | 'relay' | 'direct';

export function ForwardingPage() {
  const { accounts, mailHost, loading, refreshing, refresh, listError, domainState } = useAccounts();
  const [channel, setChannel] = useState<Channel>('all');
  const [target, setTarget] = useState<Account>();
  const modals = useLazyModals(loaders);
  const configure = (account: Account) => {
    void modals.open('relay', 'card-relay', { beforeOpen: () => setTarget(account), toastOnSlow: true });
  };
  const rows = accounts.filter(a => !isCustomAccount(a));
  const visible = rows.filter(a => channel === 'all' || (domainState === 'ready' && a.imap_host &&
    (channel === 'relay') === usesLocalRelay(a, mailHost)));
  const ready = domainState === 'ready' && !!mailHost && !listError;
  return (
    <BlurFade className="space-y-4" duration={0.2} offset={3} blur="2px">
      <PageTopbar title="转发设置" actions={
        <Button size="sm" variant="outline" onClick={refresh} disabled={refreshing}>
          <RefreshCw className={refreshing ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />刷新
        </Button>
      } />
      <section className="op-card p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[15px] font-semibold">iCloud 收件方式</h2>
          <ConsoleFilter<Channel> label="按收件方式筛选" value={channel} onChange={setChannel}
            options={[{ value: 'all', label: '全部' }, { value: 'relay', label: 'Maddy 转发' }, { value: 'direct', label: '直接收取' }]} />
        </div>
        <p className="my-3 text-xs leading-5 text-[var(--op-text-3)]">收件方式依据 IMAP 配置判断，实际转发结果请在收件箱确认。自建域名请在主号管理中配置。</p>
        {loading || domainState === 'loading' ? <p role="status">正在读取转发设置…</p> : !ready ? (
          <div role="alert" className="flex items-center gap-3 text-sm text-[var(--op-status-warn-text)]">
            暂时无法确认转发配置<Button size="xs" variant="outline" onClick={refresh} disabled={refreshing}>重试</Button>
          </div>
        ) : visible.length === 0 ? <ConsoleEmptyState icon={<Send />} title={rows.length ? '没有符合条件的主号' : '暂无 iCloud 主号'}
          actions={rows.length ? <Button size="xs" variant="outline" onClick={() => setChannel('all')}>清空筛选</Button> :
            <Button asChild size="sm"><Link to="/accounts">前往主号管理</Link></Button>} /> :
          visible.map(a => {
            const name = formatAccountDisplay(a);
            const relay = usesLocalRelay(a, mailHost);
            return (
              <div key={a.id} className="flex flex-wrap items-center gap-3 border-t border-[var(--op-border-subtle)] py-4">
                <AccountMark name={name} custom={false} />
                <Link to={`/accounts/${a.id}`} className="min-w-0 flex-1 basis-32 truncate text-sm font-medium hover:underline">
                  {name}<small className="block truncate text-[var(--op-text-3)]">{a.email}</small>
                </Link>
                <StatusDot tone={!a.enabled ? 'muted' : relay ? 'ok' : 'muted'}
                  label={(!a.enabled ? '已停用 · ' : '') + (relay ? 'Maddy 转发' : a.imap_host ? '直接收取' : '待确认')} />
                <Button className="ml-auto" size="sm" variant="outline" onClick={() => configure(a)}
                  aria-label={`${relay ? '查看配置' : '配置转发'} · ${name}`}>{relay ? '查看配置' : '配置转发'}</Button>
              </div>
            );
          })}
      </section>
      {target && modals.loaded.relay && <modals.loaded.relay open={modals.openKey === 'relay'} accountId={target.id} accountEmail={target.email}
        boundTarget={usesLocalRelay(target, mailHost) ? target.imap_username || '已配置' : undefined}
        onOpenChange={open => modals.onOpenChange('relay', open)} onBound={refresh} />}
    </BlurFade>
  );
}
