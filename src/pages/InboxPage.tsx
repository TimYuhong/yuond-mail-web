import { useState } from 'react';
import { Inbox, RefreshCw } from 'lucide-react';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { ConsoleFilter } from '../components/ConsoleFilter';
import { ConsoleSearch } from '../components/ConsoleSearch';
import { MailStatLink } from '../components/MailArtwork';
import { NotificationList, useNoticeHistory } from '../components/MailNotificationPopover';
import { useAuthCore, useRecentCodes, useVaultUnread } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { useUnreadSummary } from '../hooks/useUnreadSummary';
import './console-layout.css';

type Scope = 'all' | 'external' | 'vault' | 'unseen';

export function InboxPage() {
  const { items, readIds, unread } = useNoticeHistory();
  const { hideDetails, refreshUnread, refreshVaultUnread } = useAuthCore();
  const { refresh, unavailable } = useRecentCodes();
  const external = useUnreadSummary();
  const vault = useVaultUnread();
  const [refreshing, setRefreshing] = useState(false);
  const [scope, setScope] = useState<Scope>('all');
  const [query, setQuery] = useState('');
  const keyword = hideDetails ? '' : query.trim().toLowerCase();
  const rows = items.filter(item => {
    if (scope === 'unseen' && readIds.includes(item.id)) return false;
    if (scope === 'vault' && !item.isVaulted) return false;
    if (scope === 'external' && item.isVaulted) return false;
    return !keyword || [item.sender, item.subject, item.address].some(value => value?.toLowerCase().includes(keyword));
  });
  const update = async () => {
    setRefreshing(true);
    refresh(false);
    try {
      await Promise.all([refreshUnread(), refreshVaultUnread()]);
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <BlurFade className="space-y-4" duration={0.2} offset={3} blur="2px">
      <PageTopbar title="收件箱" actions={<Button variant="outline" size="sm" onClick={update} disabled={refreshing}>
        <RefreshCw className={refreshing ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />刷新
      </Button>} />
      <div className="mail-stat-row">
        <MailStatLink label="外部未读" value={external.mails} to="/aliases?filter=unread" art="unread" />
        <MailStatLink label="自用未读" value={vault?.mails ?? '—'} to="/vault?unread=1" art="star" />
      </div>
      <section className="op-card min-w-0 p-2 sm:p-4" aria-label="最近来信">
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 pt-1">
          <h2 className="text-[15px] font-semibold">最近来信</h2>
          <span className="text-xs text-[var(--op-text-3)]">最近 50 条通知 · 标记通知不改变邮件已读状态</span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--op-border-subtle)] px-1 py-3">
          <ConsoleFilter<Scope> label="来信范围" options={[
            { value: 'all', label: '全部' }, { value: 'external', label: '外部' },
            { value: 'vault', label: '自用' }, { value: 'unseen', label: `未看通知 ${unread}` },
          ]} value={scope} onChange={setScope} />
          {hideDetails ? <small>已隐藏来信详情</small> : (
            <div className="relative flex min-w-0 flex-auto items-center sm:max-w-80">
              <ConsoleSearch label="搜索最近来信" placeholder="搜索发件人、主题或收件地址…" value={query}
                onChange={setQuery} onClear={() => setQuery('')} />
            </div>
          )}
        </div>
        {unavailable && <div role="alert" className="flex items-center gap-3 p-3 text-xs text-[var(--op-status-warn-text)]">
          最近来信暂时无法更新<Button size="xs" variant="outline" onClick={update} disabled={refreshing}>重试</Button>
        </div>}
        {rows.length ? <NotificationList rows={rows} /> : unavailable && !items.length ? null : (
          <ConsoleEmptyState icon={<Inbox />} title={items.length ? '没有符合条件的通知' : '暂无最近来信'}
            actions={items.length ? <Button size="xs" variant="outline" onClick={() => { setQuery(''); setScope('all'); }}>清空筛选</Button> : undefined} />
        )}
      </section>
    </BlurFade>
  );
}
