import { useListTransition } from '@/hooks/useListTransition';
import { useRef, useState, useMemo } from 'react';
import { Inbox } from 'lucide-react';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { ConsoleRefresh } from '@/components/ConsoleRefresh';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { ConsoleFilter } from '../components/ConsoleFilter';
import { ConsoleSearch } from '../components/ConsoleSearch';
import { MailStatLink } from '../components/MailArtwork';
import { NoticeBulkAction, NotificationList, useNoticeHistory } from '../components/MailNotificationPopover';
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
  const list = useRef<HTMLDivElement>(null);
  useListTransition(list, scope);
  const rows = useMemo(() => items.filter(item => {
    if (scope === 'unseen' && readIds.includes(item.id)) return false;
    if (scope === 'vault' && !item.isVaulted) return false;
    if (scope === 'external' && item.isVaulted) return false;
    return !keyword || [item.sender, item.subject, item.address].some(value => value?.toLowerCase().includes(keyword));
  }), [items, scope, readIds, keyword]);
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
    <BlurFade className="console-flush-page @container">
      <PageTopbar title="收件箱" flush badge={<span className="console-topbar-count">{items.length} 条通知</span>} actions={
        <ConsoleRefresh label="刷新收件箱" busy={refreshing} onClick={update} />
      } />
      <section className="op-toolbar-strip inbox-filter-row" aria-label="最近来信">
        <div className="mail-stat-row">
          <MailStatLink label="外部未读" value={external.mails} to="/aliases?filter=unread" art="unread" />
          <MailStatLink label="自用未读" value={vault?.mails ?? '—'} to="/vault?unread=1" art="star" />
        </div>
        <div className="flex min-w-0 flex-auto flex-wrap items-center justify-between gap-2">
          <ConsoleFilter<Scope> label="来信范围" className="console-fill" controls="inbox-notices" options={[
            { value: 'all', label: '全部' }, { value: 'external', label: '外部' },
            { value: 'vault', label: '自用' }, { value: 'unseen', label: `未看通知 ${unread}` },
          ]} value={scope} onChange={setScope} />
          {hideDetails ? <small>已隐藏来信详情</small> : (
            <ConsoleSearch className="flex-auto sm:max-w-80" label="搜索最近来信" placeholder="搜索发件人、主题或收件地址…" value={query}
              onChange={setQuery} onClear={() => setQuery('')} />
          )}
        </div>
      </section>
      <section id="inbox-notices" className="console-flush-table inbox-history" aria-label="来信列表">
        <div className="flex min-h-10 items-center gap-2 border-b border-[var(--op-border-subtle)] bg-[var(--op-workspace)] px-3 text-xs sm:px-5">
          <h2 className="font-medium">最近来信</h2>
          <span role="status" className="text-[var(--op-text-3)]">{rows.length} 条</span>
          {items.length > 0 && !keyword && scope === 'all' && <NoticeBulkAction />}
        </div>
        {unavailable && <div role="alert" className="flex items-center gap-3 p-3 text-xs text-[var(--op-status-warn-text)]">
          最近来信暂时无法更新<Button size="xs" variant="outline" onClick={update} disabled={refreshing}>重试</Button>
        </div>}
        <div ref={list}>
          {rows.length ? <NotificationList rows={rows} /> : unavailable && !items.length ? null : (
            <ConsoleEmptyState icon={<Inbox />} title={items.length ? '没有符合条件的通知' : '暂无最近来信'}
              actions={items.length ? <Button size="xs" variant="outline" onClick={() => { setQuery(''); setScope('all'); }}>清空筛选</Button> : undefined} />
          )}
        </div>
      </section>
      <footer className="op-table-footer text-xs leading-5 text-[var(--op-text-3)]">
        最多显示最近 50 条通知 · 标记通知已看不改变邮件已读状态
      </footer>
    </BlurFade>
  );
}
