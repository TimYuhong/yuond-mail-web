import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ArrowUp, CheckCheck, Inbox } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ConsoleRefresh, ConsoleReset } from '@/components/ConsoleRefresh';
import { ConsoleEmptyState } from '@/components/ConsoleEmptyState';
import { ConsoleFilter } from '@/components/ConsoleFilter';
import { ConsoleSearch } from '@/components/ConsoleSearch';
import { MailStatLink } from '@/components/MailArtwork';
import { MailRowContent, useNoticeHistory } from '@/components/MailNotificationPopover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ListHoverPill } from '@/components/ListHoverPill';
import { MailActiveBackground } from '@/components/MailActiveBackground';
import { HistoryDivider } from '@/components/HistoryDivider';
import { HistoryReader } from '@/components/HistoryReader';
import { SearchableSelect } from '@/design-system/patterns';
import { useAuthCore, useRecentCodes, useVaultUnread } from '@/context/AuthContext';
import { PageTopbar } from '@/context/TopbarContext';
import { useInboxHistory } from '@/hooks/useInboxHistory';
import { useListTransition } from '@/hooks/useListTransition';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useUnreadSummary } from '@/hooks/useUnreadSummary';
import { api } from '@/lib/api';
import { reconcileAliasItems } from '@/lib/aliasReconcile';
import { formatAccountDisplay, formatShortTime } from '@/lib/format';
import { allMail, messageKey, newerThan, type InboxFilter, type InboxItem, type MailDirection } from '@/lib/inboxHistory';
import { parseSender } from '@/lib/mailSender';
import type { Account } from '@/lib/types';
import './console-layout.css';
import './list-panel.css';
import './inbox-history.css';

export function InboxPage() {
  const { sessionGen } = useAuthCore();
  return <History key={sessionGen} />;
}

const HistoryRow = memo(function HistoryRow({ item, selected, hideDetails, busy, onOpen, onToggle }: {
  item: InboxItem;
  selected: boolean;
  hideDetails: boolean;
  busy: boolean;
  onOpen: (item: InboxItem) => void;
  onToggle: (item: InboxItem) => void;
}) {
  const sender = parseSender(item.from);
  const date = new Date(item.received_at);
  const short = formatShortTime(item.received_at);
  const time = date.getFullYear() < new Date().getFullYear() ? date.getFullYear() + '-' + short.slice(0, 5) : short;
  return (
    <li className="op-notice" data-read={!item.unread} data-selected={selected || undefined}>
      {selected && <MailActiveBackground scope="history" />}
      <MailRowContent mail read={!item.unread} hideDetails={hideDetails} busy={busy} senderEmail={sender.email}
        item={{ title: '邮件', subject: item.subject || '（无主题）', time, address: item.address,
          sender: sender.name || sender.email || sender.full || '未知发件人', isVaulted: item.is_vaulted }}
        selected={selected} onOpen={() => onOpen(item)} onToggle={() => onToggle(item)} />
    </li>
  );
});

function History() {
  const { hideDetails, refreshUnread, refreshVaultUnread, openInbox, sseConnected } = useAuthCore();
  const { refresh } = useRecentCodes();
  const { items: notices, mark, markBatch } = useNoticeHistory();
  const external = useUnreadSummary();
  const vault = useVaultUnread();
  const { result, pending, crossing, switching, error, news, busy, filter, toggle, scopeVersion,
    modify, reload, turn, retry, transitionKey, current, select, write, markHistory, remember } = useInboxHistory();
  const [media] = useState(() => typeof window !== 'undefined'
    ? window.matchMedia('(max-width: 767px), (max-width: 1023px) and (max-height: 500px)') : null);
  const [mobile, setMobile] = useState(media?.matches ?? false);
  useLayoutEffect(() => {
    if (!media) return;
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [media]);
  const reading = !!current && mobile;
  const [accounts, setAccounts] = useState<Account[]>(() => api.peekDirectory().accounts ?? []);
  const [directoryError, setDirectoryError] = useState(false);
  const [directoryVersion, loadAccounts] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useListTransition(list, transitionKey, '[data-slot="table-body"]');
  const save = useRef(remember);
  useLayoutEffect(() => { save.current = remember; }, [remember]);
  useLayoutEffect(() => {
    const panel = list.current;
    return () => save.current(panel?.scrollTop ?? 0);
  }, []);
  const committed = result?.request;
  useLayoutEffect(() => {
    const panel = list.current;
    if (!panel || !committed) return;
    // A new history viewport already starts at 0. Setting it again forces
    // layout for all 30 just-mounted rows before the browser can paint.
    if (committed.resume?.top) panel.scrollTop = committed.resume.top;
    if (!committed.step) return;
    const button = panel.querySelector<HTMLElement>('[data-selected] .op-notice-open');
    if (!button) return;
    if (committed.step.focus && !mobile &&
        (document.activeElement === document.body || panel.contains(document.activeElement))) {
      button.focus({ preventScroll: true });
    }
    // Scroll only this viewport. The mobile reader covers the list while
    // navigating, but Back must land on the correct page and delivery.
    panel.scrollTop = committed.step.direction === 1 ? 0 : panel.scrollHeight;
  }, [committed]);

  useEffect(() => {
    const controller = new AbortController();
    api.listAccounts(controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setAccounts(previous => reconcileAliasItems(previous, data));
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
  const seen = useCallback((mail: InboxItem) => {
    const notice = latestNotices.current.find(n => n.messageId === mail.id && n.address?.toLowerCase() === mail.address.toLowerCase());
    if (notice) mark(notice.id, true);
  }, [mark]);
  const open = useCallback((mail: InboxItem) => {
    if (hideDetails) {
      // Explicit reads in privacy mode stay in the existing transient drawer.
      seen(mail);
      openInbox(mail.address, mail.is_vaulted, mail.id);
    } else {
      select(mail);
    }
  }, [hideDetails, seen, openInbox, select]);
  const onRead = useCallback((mail: InboxItem) => {
    seen(mail);
    if (mail.unread) void write(mail, 'read');
  }, [seen, write]);
  const remove = useCallback((mail: InboxItem) => write(mail, 'delete'), [write]);
  const page = result?.cursors.length ?? 1;
  const rows = result?.items ?? [];
  const filtered = filter.scope !== 'all' || filter.state !== 'all' || filter.accountId !== null || !!filter.q;
  const locked = pending || !!error || !!busy.size;
  const [confirmation, setConfirmation] = useState<{ first: string; filter: InboxFilter; version: number } | null>(null);
  const firstCursor = result?.cursors[0];
  const otherUnread = (filter.scope !== 'vault' && external.mails > 0) ||
    (filter.scope !== 'external' && (!vault || vault.mails > 0));
  const canMark = !!firstCursor && rows.length > 0 && !locked && filter.state !== 'read' &&
    (rows.some(row => row.unread) || (otherUnread && (page > 1 || !!result?.next_cursor)));
  const markOpen = confirmation?.filter === filter && confirmation.version === scopeVersion;
  const scopeName = filter.scope === 'all' ? '外部和自用邮箱' : filter.scope === 'vault' ? '自用邮箱' : '外部邮箱';
  const accountName = filter.accountId === null ? '全部主号'
    : options.find(option => option.value === String(filter.accountId))?.label ?? '所选主号';
  const confirmRead = async () => {
    if (!confirmation || !markOpen) return;
    const receipt = await markHistory(confirmation.first, latestNotices.current.map(n => n.id));
    if (!receipt) return;
    markBatch(receipt.notice_ids);
    setConfirmation(null);
    toast.success(receipt.changed ? `已将 ${receipt.changed} 封邮件标为已读` : '没有需要标记的未读邮件');
  };
  const reset = () => modify(allMail);
  const update = () => {
    loadAccounts(n => n + 1);
    refresh(false);
    void refreshUnread();
    void refreshVaultUnread();
    reload();
  };
  const index = current ? rows.findIndex(row => messageKey(row) === messageKey(current)) : -1;
  // A read may already have left an unread-only list. Navigate its surviving neighbours.
  const insertion = current && index < 0 ? rows.findIndex(row => !newerThan(row, current)) : index;
  const previous = current ? rows[(insertion < 0 ? rows.length : insertion) - 1] : undefined;
  const next = current ? rows[index < 0 ? insertion : index + 1] : undefined;
  const restoreFocus = useRef<number | null>(null);
  const close = () => {
    // The last unread item can disappear after it is opened. In that case,
    // return to the previous row, not to an off-screen first message.
    restoreFocus.current = insertion < 0 ? rows.length - 1 : insertion;
    select(null);
  };
  useLayoutEffect(() => {
    // If the focused row just left the unread list, keep ↑/↓ and Escape
    // working without stealing focus from a search, a dialog or the letter.
    if (current && index < 0 && !mobile && document.activeElement === document.body) {
      list.current?.focus({ preventScroll: true });
    }
    if (current || restoreFocus.current === null) return;
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('.op-notice-open');
    (buttons?.[restoreFocus.current] ?? list.current)?.focus({ preventScroll: true });
    restoreFocus.current = null;
  }, [current, index, mobile]);
  const reduced = usePrefersReducedMotion();
  const follow = useRef<string | null>(null);
  const selection = current && messageKey(current);
  useLayoutEffect(() => {
    const panel = list.current;
    const requested = follow.current;
    follow.current = null;
    if (!panel || !selection || mobile || requested !== selection) return;
    // Coalesce rapid toolbar navigation over the reader's entrance animation.
    // Manual scrolling wins. Never move a phone list under the full-screen letter.
    const timer = window.setTimeout(() => {
      const button = panel.querySelector<HTMLElement>('[data-selected] .op-notice-open');
      if (!button) return;
      const row = button.getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      const delta = row.bottom <= bounds.top ? row.top - bounds.top :
        row.top >= bounds.bottom ? row.bottom - bounds.bottom : 0;
      if (delta) panel.scrollBy({ top: delta, behavior: reduced ? 'instant' : 'smooth' });
    }, 140);
    // An earlier smooth follow can still dispatch scroll events here. Only
    // user input should cancel navigation to the final selected row.
    const cancel = () => window.clearTimeout(timer);
    panel.addEventListener('wheel', cancel, { once: true, passive: true });
    panel.addEventListener('pointerdown', cancel, { once: true, passive: true });
    return () => {
      cancel();
      panel.removeEventListener('wheel', cancel);
      panel.removeEventListener('pointerdown', cancel);
    };
  }, [selection, mobile, reduced]);
  const step = (mail: InboxItem, focus = false) => {
    follow.current = focus || mobile ? null : messageKey(mail);
    // At either edge the active toolbar button becomes disabled. Keep the
    // keyboard in the reader so Escape and the opposite direction still work.
    if (!focus && ((mail === rows[0] && page === 1) || (mail === rows.at(-1) && !result?.next_cursor))) {
      document.activeElement?.closest('.history-reader-bar')
        ?.querySelector<HTMLButtonElement>('.history-reader-back')?.focus({ preventScroll: true });
    }
    open(mail);
    if (focus && !mobile) {
      const button = list.current?.querySelectorAll<HTMLButtonElement>('.op-notice-open')[rows.indexOf(mail)];
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
  };
  function navigate(direction: MailDirection, focus = false) {
    if (!current || crossing || switching || error) return;
    const target = direction === 1 ? next : previous;
    if (target) step(target, focus);
    else turn(direction, current, focus);
  }
  const handleKey = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey ||
        event.nativeEvent.isComposing || !(event.target instanceof HTMLElement) ||
        !event.currentTarget.contains(event.target)) return;
    if (event.key === 'Escape' && current) {
      event.preventDefault();
      close();
      return;
    }
    if (hideDetails || switching || error || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const direction = event.key === 'ArrowUp' ? -1 : 1;
    if (current && (event.target === list.current || event.target.closest('.history-reader-bar'))) {
      event.preventDefault();
      navigate(direction, event.target === list.current);
      return;
    }
    if (!event.target.matches('.op-notice-open')) return;
    event.preventDefault();
    const buttons = list.current?.querySelectorAll('.op-notice-open');
    const origin = buttons ? Array.from(buttons).indexOf(event.target) : -1;
    if (origin < 0 || crossing) return;
    const target = rows[origin + direction];
    if (target) step(target, true);
    else turn(direction, rows[origin], true);
  };

  return (
    <div className="console-flush-page console-list-page history-page @container"
      data-route-ready={result && !pending && !error ? 'inbox' : undefined}>
      <PageTopbar title="收件箱" flush actions={
        <ConsoleRefresh label="刷新收件箱" busy={switching} onClick={update} />
      } />
      <section inert={reading} className="op-toolbar-strip inbox-filter-row" aria-label="筛选邮件">
        <div className="history-segments">
          <ConsoleFilter<InboxFilter['scope']> label="来信范围" controls="inbox-history" options={[
            { value: 'all', label: '全部' }, { value: 'external', label: '外部' }, { value: 'vault', label: '自用' },
          ]} value={filter.scope} onChange={scope => modify({ scope })} />
          <ConsoleFilter<InboxFilter['state']> label="阅读状态" controls="inbox-history" options={[
            { value: 'all', label: '不限' }, { value: 'unread', label: '未读' }, { value: 'read', label: '已读' },
          ]} value={filter.state} onChange={state => modify({ state })} />
        </div>
        <div className="history-search">
          <SearchableSelect className="console-account-select op-searchable-select" options={options}
            label="按主号筛选邮件" value={String(filter.accountId ?? 'all')} placeholder="筛选主号…"
            onValueChange={(v: string) => modify({ accountId: v === 'all' ? null : Number(v) })} />
          {hideDetails ? <small>已隐藏来信详情</small> :
            <ConsoleSearch className="flex-1" label="搜索历史邮件" placeholder="发件人、主题或收件地址…" maxLength={200}
              value={filter.q} onChange={q => modify({ q }, !!q.trim())} onClear={() => modify({ q: '' })} onSubmit={reload} />}
        </div>
        <div className="mail-stat-row">
          <MailStatLink label="外部未读" value={external.mails} to="/aliases?filter=unread" art="unread" />
          <MailStatLink label="自用未读" value={vault?.mails ?? '—'} to="/vault?unread=1" art="star" />
        </div>
      </section>
      <ConfirmDialog open={markOpen} title="将历史邮件全部标为已读？"
        description={`${accountName} · ${scopeName}${filter.q.trim() ? ' · 当前搜索结果' : ''}\n这会将所有页中符合条件的邮件标为已读，并在后台同步到主号。新到的邮件仍保留未读。`}
        confirmLabel="全部标为已读" onOpenChange={open => { if (!open) setConfirmation(null); }} onConfirm={confirmRead} />
      <div className="history-workspace" onKeyDown={handleKey}>
        <div className="console-list-panel history-panel" inert={reading}>
          <div className="history-status flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--op-border-subtle)] bg-[var(--op-workspace)] px-3 text-xs sm:px-4">
            <h2 className="font-semibold">历史邮件</h2>
            {filtered && <ConsoleReset label="清空筛选" onClick={reset} />}
            <div role="status" className="ml-auto text-[var(--op-text-3)]">
              {news.available && !switching ? (
                <Button size="xs" onClick={reload} disabled={busy.size > 0} aria-label="有新邮件，查看最新">
                  <ArrowUp aria-hidden="true" />有新邮件
                </Button>
              ) : news.delayed ? '提醒延迟，请刷新' : sseConnected ? '实时接收' : '定时更新'}
            </div>
            <Button type="button" size="xs" variant="ghost" disabled={!canMark}
              onClick={() => firstCursor && setConfirmation({ first: firstCursor, filter, version: scopeVersion })}>
              <CheckCheck aria-hidden="true" />全部已读
            </Button>
          </div>
          {directoryError && <div role="alert" className="history-warning">
            主号列表加载失败<Button size="xs" variant="outline" onClick={() => loadAccounts(n => n + 1)}>重试</Button>
          </div>}
          {error && <div role="alert" className="history-warning">
            {error}<Button size="xs" variant="outline" onClick={retry}>重试</Button>
            <Button size="xs" variant="ghost" onClick={reload}>返回最新</Button>
          </div>}
          <ScrollArea className="mail-scroll-rail min-h-0 flex-1" viewportRef={list}
            viewportProps={{ id: 'inbox-history', tabIndex: -1, role: 'region', 'aria-label': '来信列表',
              'aria-busy': pending, className: 'console-flush-table mail-page inbox-history' }}>
            <div data-slot="table-body" data-pending={(switching || !!error) || undefined} inert={switching || !!error}>
              {rows.length ? (
                <ul className="op-notices-list">
                  {rows.map(item => <HistoryRow key={messageKey(item)} item={item}
                    selected={current === item} hideDetails={hideDetails} busy={busy.has(messageKey(item))}
                    onOpen={open} onToggle={toggle} />)}
                </ul>
              ) : !result ? !error && (
                <div aria-hidden="true" className="space-y-4 p-4">
                  {[1, 2, 3, 4, 5].map(i => <Skeleton key={i} className="h-8 w-full" />)}
                </div>
              ) : (
                <ConsoleEmptyState icon={<Inbox />} title={filtered ? '没有符合条件的邮件' : '暂无邮件'}
                  actions={filtered && <Button size="xs" variant="outline" onClick={reset}>清空筛选</Button>} />
              )}
              {rows.length > 0 && <ListHoverPill selector=".op-notice" />}
            </div>
          </ScrollArea>
          <footer className="op-table-footer flex items-center justify-between gap-1 text-xs text-[var(--op-text-3)]">
            <span role="status" className="tabular-nums">
              {error ? '加载失败' : !result ? '正在加载…' : crossing ? '正在翻页…' : switching ? '正在更新…' : '第 ' + page + ' 页 · ' + rows.length + ' 封'}
            </span>
            <div className="flex items-center gap-1">
              {page > 2 && <Button variant="ghost" size="xs" disabled={locked} onClick={reload}>最新</Button>}
              <Button variant="outline" size="xs" disabled={locked || page === 1} onClick={() => turn(-1)}>上一页</Button>
              <Button variant="outline" size="xs" disabled={locked || !result?.next_cursor} onClick={() => turn(1)}>下一页</Button>
            </div>
          </footer>
        </div>
        <HistoryDivider />
        <HistoryReader item={current} mobile={mobile} hidden={hideDetails}
          previous={!!previous || page > 1} next={!!next || !!result?.next_cursor} crossing={crossing}
          busy={!!crossing || (!!current && busy.has(messageKey(current)))}
          onRead={onRead} onDelete={remove} onClose={close} onNavigate={navigate} />
      </div>
    </div>
  );
}
