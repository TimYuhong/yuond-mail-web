import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Inbox } from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ConsoleRefresh, ConsoleReset } from '@/components/ConsoleRefresh';
import { ConsoleEmptyState } from '@/components/ConsoleEmptyState';
import { ConsoleFilter } from '@/components/ConsoleFilter';
import { ConsoleSearch } from '@/components/ConsoleSearch';
import { MailStatLink } from '@/components/MailArtwork';
import { MailRowContent, useNoticeHistory } from '@/components/MailNotificationPopover';
import { MailboxPreviewButton } from '@/components/MailboxActions';
import { HistoryPreview } from '@/components/HistoryPreview';
import { SearchableSelect } from '@/design-system/patterns';
import { useAuthCore, useRecentCodes, useVaultUnread } from '@/context/AuthContext';
import { PageTopbar } from '@/context/TopbarContext';
import { useInboxHistory } from '@/hooks/useInboxHistory';
import { useListTransition } from '@/hooks/useListTransition';
import { useUnreadSummary } from '@/hooks/useUnreadSummary';
import { api } from '@/lib/api';
import { formatAccountDisplay, formatShortTime } from '@/lib/format';
import { allMail, messageKey, type InboxFilter, type InboxItem } from '@/lib/inboxHistory';
import { parseSender } from '@/lib/mailSender';
import type { Account } from '@/lib/types';
import './console-layout.css';
import './list-panel.css';
import './inbox-history.css';

export function InboxPage() {
  const { sessionGen } = useAuthCore();
  return <History key={sessionGen} />;
}

const HistoryRow = memo(function HistoryRow({ item, expanded, hideDetails, busy, inboxOpen, onPreview, onOpen, onToggle }: {
  item: InboxItem;
  expanded: boolean;
  hideDetails: boolean;
  busy: boolean;
  inboxOpen: boolean;
  onPreview: (id: string | null) => void;
  onOpen: (item: InboxItem) => void;
  onToggle: (item: InboxItem) => void;
}) {
  const sender = parseSender(item.from);
  const open = () => onOpen(item);
  const date = new Date(item.received_at);
  const short = formatShortTime(item.received_at);
  const time = date.getFullYear() < new Date().getFullYear() ? date.getFullYear() + '-' + short.slice(0, 5) : short;
  return (
    <li className="op-notice" data-read={!item.unread} data-expanded={expanded || undefined}>
      <MailRowContent mail read={!item.unread} hideDetails={hideDetails} busy={busy}
        item={{ title: '邮件', subject: item.subject || '（无主题）', time, address: item.address,
          sender: sender.name || sender.email || sender.full || '未知发件人', isVaulted: item.is_vaulted }}
        onOpen={open} onToggle={() => onToggle(item)}
        preview={!hideDetails && <MailboxPreviewButton layout="history" rowId={item.id} aliasId={item.alias_id}
          expanded={expanded} onToggle={() => onPreview(expanded ? null : messageKey(item))} />} />
      {!hideDetails && <AnimatePresence initial={false}>
        {expanded && <HistoryPreview key={messageKey(item)} item={item} inboxOpen={inboxOpen}
          onOpen={open} onClose={() => onPreview(null)} />}
      </AnimatePresence>}
    </li>
  );
});

function History() {
  const { hideDetails, refreshUnread, refreshVaultUnread, openInbox, inboxTarget, sseConnected } = useAuthCore();
  const { refresh } = useRecentCodes();
  const { items: notices, mark } = useNoticeHistory();
  const external = useUnreadSummary();
  const vault = useVaultUnread();
  const { result, pending, switching, error, news, busy, filter, toggle, scopeVersion,
    modify, reload, turn, retry, transitionKey } = useInboxHistory();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [directoryError, setDirectoryError] = useState(false);
  const [directoryVersion, loadAccounts] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useListTransition(list, transitionKey, '[data-slot="table-body"]');

  useEffect(() => {
    const controller = new AbortController();
    api.listAccounts(controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setAccounts(data);
      setDirectoryError(false);
    }).catch(() => { if (!controller.signal.aborted) setDirectoryError(true); });
    return () => controller.abort();
  }, [directoryVersion, scopeVersion]);
  const options = useMemo(() => [
    { value: 'all', label: '全部主号' },
    ...accounts.map(a => ({ value: String(a.id), label: formatAccountDisplay(a) })),
  ], [accounts]);
  // Bell updates should not recreate the open action for every historical row.
  const latestNotices = useRef(notices);
  useLayoutEffect(() => { latestNotices.current = notices; }, [notices]);
  const open = useCallback((mail: InboxItem) => {
    const notice = latestNotices.current.find(n => n.messageId === mail.id && n.address?.toLowerCase() === mail.address.toLowerCase());
    if (notice) mark(notice.id, true);
    openInbox(mail.address, mail.is_vaulted, mail.id);
  }, [mark, openInbox]);
  const page = result?.cursors.length ?? 1;
  const rows = result?.items ?? [];
  const filtered = filter.scope !== 'all' || filter.state !== 'all' || filter.accountId !== null || !!filter.q;
  const locked = pending || !!error || !!busy.size;
  const reset = () => modify(allMail);
  const update = () => {
    loadAccounts(n => n + 1);
    refresh(false);
    void refreshUnread();
    void refreshVaultUnread();
    reload();
  };
  useEffect(() => {
    if (hideDetails || switching || error || !rows.some(row => messageKey(row) === expanded)) setExpanded(null);
  }, [hideDetails, switching, error, rows, expanded]);

  return (
    <div className="console-flush-page console-list-page history-page @container">
      <PageTopbar title="收件箱" flush actions={
        <ConsoleRefresh label="刷新收件箱" busy={switching} onClick={update} />
      } />
      <section className="op-toolbar-strip inbox-filter-row" aria-label="筛选邮件">
        <div className="history-segments">
          <ConsoleFilter<InboxFilter['scope']> label="来信范围" controls="inbox-history" options={[
            { value: 'all', label: '全部' }, { value: 'external', label: '外部' }, { value: 'vault', label: '自用' },
          ]} value={filter.scope} onChange={scope => modify({ scope })} />
          <ConsoleFilter<InboxFilter['state']> label="阅读状态" controls="inbox-history" options={[
            { value: 'all', label: '不限' }, { value: 'unread', label: '未读' }, { value: 'read', label: '已读' },
          ]} value={filter.state} onChange={state => modify({ state })} />
        </div>
        <div className="history-search">
          {hideDetails ? <small>已隐藏来信详情</small> :
            <ConsoleSearch className="flex-1" label="搜索历史邮件" placeholder="发件人、主题或收件地址…" maxLength={200}
              value={filter.q} onChange={q => modify({ q }, !!q.trim())} onClear={() => modify({ q: '' })} onSubmit={reload} />}
          <SearchableSelect className="console-account-select op-searchable-select" options={options}
            label="按主号筛选邮件" value={String(filter.accountId ?? 'all')} placeholder="筛选主号…"
            onValueChange={(v: string) => modify({ accountId: v === 'all' ? null : Number(v) })} />
        </div>
        <div className="mail-stat-row">
          <MailStatLink label="外部未读" value={external.mails} to="/aliases?filter=unread" art="unread" />
          <MailStatLink label="自用未读" value={vault?.mails ?? '—'} to="/vault?unread=1" art="star" />
        </div>
      </section>
      <div className="console-list-panel history-panel">
        <div className="history-status flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--op-border-subtle)] bg-[var(--op-workspace)] px-3 text-xs sm:px-4">
          <h2 className="font-semibold">历史邮件</h2>
          {filtered && <ConsoleReset label="清空筛选" onClick={reset} />}
          <div role="status" className="ml-auto text-[var(--op-text-3)]">
            {news.available && !switching ? (
              <Button size="xs" onClick={reload} disabled={busy.size > 0}>
                <ArrowUp aria-hidden="true" />有新邮件，查看最新
              </Button>
            ) : news.delayed ? '提醒延迟，请刷新' : sseConnected ? '实时接收' : '定时更新'}
          </div>
        </div>
        {directoryError && <div role="alert" className="history-warning">
          主号列表加载失败<Button size="xs" variant="outline" onClick={() => loadAccounts(n => n + 1)}>重试</Button>
        </div>}
        {error && <div role="alert" className="history-warning">
          {error}<Button size="xs" variant="outline" onClick={retry}>重试</Button>
          <Button size="xs" variant="ghost" onClick={reload}>返回最新</Button>
        </div>}
        <section id="inbox-history" ref={list} className="console-flush-table mail-page inbox-history"
          aria-label="来信列表" aria-busy={pending}>
          <div data-slot="table-body" data-pending={(switching || !!error) || undefined} inert={switching || !!error}>
            {rows.length ? (
              <ul className="op-notices-list">
                {rows.map(item => <HistoryRow key={messageKey(item)} item={item}
                  expanded={!hideDetails && expanded === messageKey(item)} hideDetails={hideDetails}
                  inboxOpen={expanded === messageKey(item) && !!inboxTarget} busy={busy.has(messageKey(item))}
                  onPreview={setExpanded} onOpen={open} onToggle={toggle} />)}
              </ul>
            ) : !result ? !error && (
              <div aria-hidden="true" className="space-y-4 p-4">
                {[1, 2, 3, 4, 5].map(i => <Skeleton key={i} className="h-8 w-full" />)}
              </div>
            ) : (
              <ConsoleEmptyState icon={<Inbox />} title={filtered ? '没有符合条件的邮件' : '暂无邮件'}
                actions={filtered && <Button size="xs" variant="outline" onClick={reset}>清空筛选</Button>} />
            )}
          </div>
        </section>
        <footer className="op-table-footer flex items-center justify-between gap-1 text-xs text-[var(--op-text-3)]">
          <span role="status" className="tabular-nums">
            {error ? '加载失败' : !result ? '正在加载…' : switching ? '正在更新…' : '第 ' + page + ' 页 · ' + rows.length + ' 封'}
          </span>
          <div className="flex items-center gap-1">
            {page > 2 && <Button variant="ghost" size="xs" disabled={locked} onClick={reload}>最新</Button>}
            <Button variant="outline" size="xs" disabled={locked || page === 1} onClick={() => turn(-1)}>上一页</Button>
            <Button variant="outline" size="xs" disabled={locked || !result?.next_cursor} onClick={() => turn(1)}>下一页</Button>
          </div>
        </footer>
      </div>
    </div>
  );
}
