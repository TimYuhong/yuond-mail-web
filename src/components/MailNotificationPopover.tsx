import { formatUnreadCount } from '@/lib/format';
import { ListHoverPill } from '@/components/ListHoverPill';
import { createContext, useCallback, useContext, useLayoutEffect, type ReactNode, type Ref, memo, useMemo, useEffect, useId, useRef, useState } from 'react';
import { Bell, CheckCheck, EyeOff, Inbox, Mail, MailOpen, Undo2 } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { SenderMark } from './SenderMark';
import { CodeRow } from './CodeRow';
import { useAuthCore, useRecentCodes, type MailNotification } from '../context/AuthContext';
import './mail-notification-popover.css';

type Props = {
  reducedMotion: boolean;
};

function useHistoryState(items: MailNotification[]) {
  const [readIds, setReadIds] = useState<string[]>([]);
  const [beforeAll, setBeforeAll] = useState<string[] | null>(null);
  const latest = useRef(items);
  useLayoutEffect(() => { latest.current = items; }, [items]);
  const mark = useCallback((id: string, read: boolean) => {
    setBeforeAll(null);
    const snapshot = latest.current;
    setReadIds(previous => snapshot.filter(item =>
      item.id === id ? read : previous.includes(item.id)
    ).map(item => item.id));
  }, []);
  const markBatch = useCallback((ids: string[]) => {
    if (!ids.length) return;
    const snapshot = latest.current;
    setBeforeAll(null);
    setReadIds(previous => {
      const read = new Set([...previous, ...ids]);
      return snapshot.filter(item => read.has(item.id)).map(item => item.id);
    });
  }, []);
  return useMemo(() => {
    const unread = items.filter(item => !readIds.includes(item.id)).length;
    function toggleAll() {
      if (unread) {
        setBeforeAll(readIds);
        setReadIds(items.map(item => item.id));
      } else {
        setReadIds(beforeAll ?? []);
        setBeforeAll(null);
      }
    }

    return { items, readIds, unread, mark, markBatch, toggleAll };
  }, [items, readIds, beforeAll, mark, markBatch]);
}

const HistoryContext = createContext<ReturnType<typeof useHistoryState> | null>(null);

export function NoticeHistoryProvider({ items, children }: { items: MailNotification[]; children: ReactNode }) {
  const history = useHistoryState(items);
  return <HistoryContext.Provider value={history}>{children}</HistoryContext.Provider>;
}

export function useNoticeHistory() {
  const history = useContext(HistoryContext);
  if (!history) throw new Error('Missing notice history');
  return history;
}

// The dashboard shares the bell's privacy, read state, and exact message target.
export function NotificationList({ firstRow, onOpen, limit, rows }: {
  firstRow?: Ref<HTMLLIElement>;
  onOpen?: () => void;
  limit?: number;
  rows?: MailNotification[];
}) {
  const { items: history, readIds, mark } = useNoticeHistory();
  const { hideDetails, openInbox } = useAuthCore();
  const items = rows ?? (limit ? history.slice(0, limit) : history);
  return items.length === 0 ? (
    <div className="op-notices-empty">
      <Inbox size={25} strokeWidth={1.5} aria-hidden="true" />
      暂无新信通知
    </div>
  ) : (
    <ul className="op-notices-list min-h-0 overflow-y-auto overscroll-contain">
      {items.map((item, index) => (
        <NoticeRow key={item.id} item={item} read={readIds.includes(item.id)}
          rowRef={index === 0 ? firstRow : undefined} hideDetails={hideDetails}
          mark={mark} onOpen={onOpen} openInbox={openInbox} />
      ))}
      <ListHoverPill tag="li" selector=".op-notice" />
    </ul>
  );
}

export const NoticeRow = memo(function NoticeRow({ item, read, rowRef, hideDetails, mark, onOpen, openInbox }: {
  item: MailNotification;
  read: boolean;
  rowRef?: Ref<HTMLLIElement>;
  hideDetails: boolean;
  mark: (id: string, read: boolean) => void;
  onOpen?: () => void;
  openInbox: ReturnType<typeof useAuthCore>['openInbox'];
}) {
  return (
    <li ref={rowRef} className="op-notice" data-read={read}>
      <MailRowContent item={item} read={read} hideDetails={hideDetails}
        onToggle={() => mark(item.id, !read)}
        onOpen={() => {
          if (!item.address) return;
          if (!read) mark(item.id, true);
          onOpen?.();
          openInbox(item.address, Boolean(item.isVaulted), item.messageId);
        }} />
    </li>
  );
});

export function MailRowContent({ item, read, hideDetails, onOpen, onToggle, selected, busy, mail, senderEmail }: {
  senderEmail?: string;
  item: Pick<MailNotification, 'sender' | 'brand' | 'senderDomain' | 'subject' | 'address' | 'time' | 'isVaulted' | 'title'>;
  read: boolean;
  hideDetails: boolean;
  onOpen: () => void;
  onToggle: () => void;
  selected?: boolean;
  busy?: boolean;
  mail?: boolean;
}) {
  const { sender, subject, address, time, isVaulted } = item;
  const vaulted = Boolean(isVaulted);
  const title = hideDetails ? '新邮件' : sender || subject || (!address && item.title) || '新邮件';
  const detail = !hideDetails && sender && subject ? subject : undefined;
  const action = mail ? (read ? '标为未读' : '标为已读') : (read ? '标为未看' : '标为已看');
  const noun = mail ? '邮件' : '通知';
  const tooltip = hideDetails
    ? '新邮件，内容已隐藏'
    : [title, detail, address].filter(Boolean).join('\n');
  return (
    <>
      <button
        type="button"
        disabled={!address}
        className="op-notice-open"
        aria-current={selected || undefined}
        aria-controls={mail ? 'inbox-reader' : undefined}
        title={tooltip}
        onClick={onOpen}
      >
        {hideDetails ? <SenderMark /> : <SenderMark sender={sender} email={senderEmail} brand={item.brand} domain={item.senderDomain} />}
        <span className="sr-only">{mail ? (read ? '已读，读信' : '未读，读信') : (read ? '已看通知' : '未看通知')}{!mail && address && '，打开收件箱'}</span>
        <span className="op-notice-heading">
          <bdi className="op-notice-title truncate">{title}</bdi>
          {!hideDetails && vaulted ? <span className="op-notice-vault">自用</span> : null}
        </span>
        <span className="op-notice-time text-[11px] tabular-nums">{time}</span>
        {detail && <bdi className="op-notice-detail truncate">{detail}</bdi>}
        <span className="op-notice-address flex items-center gap-1 text-[11.5px]">
          <Inbox size={12} className="shrink-0" aria-hidden="true" />
          <bdi className="truncate">{hideDetails ? '内容已隐藏' : address || '未提供收件地址'}</bdi>
        </span>
      </button>
      <button
        type="button"
        className="op-notice-toggle"
        title={`将${noun}${action}`}
        aria-label={`将「${title}」的${noun}${action}`}
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={onToggle}
      >
        {read ? <MailOpen size={16} aria-hidden="true" /> : <Mail size={16} aria-hidden="true" />}
      </button>
    </>
  );
}

export function NoticeBulkAction() {
  const { toggleAll, unread } = useNoticeHistory();
  return (
    <button type="button" onClick={toggleAll} className="op-notices-bulk">
      {unread ? <CheckCheck size={15} aria-hidden="true" /> : <Undo2 size={14} aria-hidden="true" />}
      {unread ? '全部已看' : '恢复未看'}
    </button>
  );
}

export const MailNotificationPopover = memo(function MailNotificationPopover({
  reducedMotion,
}: Props) {
  const { items, unread } = useNoticeHistory();
  const badge = formatUnreadCount(unread);
  const { hideDetails, setHideDetails } = useAuthCore();
  const { codes, more, unavailable, refresh } = useRecentCodes();
  const headingId = useId();
  const prefId = useId();
  const prefDescId = useId();
  const [open, setOpen] = useState(false);
  const [frozenIds, setFrozenIds] = useState<string[]>([]);
  const bell = useRef<SVGSVGElement>(null);
  const firstRow = useRef<HTMLLIElement>(null);
  const openingInbox = useRef(false);
  const closeForInbox = useCallback(() => {
    openingInbox.current = true;
    setOpen(false);
  }, []);
  const newestId = items[0]?.id;
  const previousId = useRef(newestId);
  const ringing = useRef<Animation | undefined>(undefined);
  useEffect(() => () => ringing.current?.cancel(), [reducedMotion]);
  function refreshCodes() {
    setFrozenIds(codes.map(code => code.id));
  }

  // Only a new event animates. Later sender enrichment and reopening keep rows still.
  useEffect(() => {
    const changed = newestId !== previousId.current;
    previousId.current = newestId;
    if (!changed || !newestId || reducedMotion || document.hidden) return;
    // A stream of batches must not keep resetting the bell to its first frame.
    if (!firstRow.current && ringing.current?.playState !== 'running') {
      ringing.current = bell.current?.animate(
        { rotate: ['0deg', '-16deg', '12deg', '-6deg', '3deg', '0deg'] },
        { duration: 440, easing: 'ease-out' },
      );
    }
    const enter = firstRow.current?.animate(
      { transform: ['translateY(-5px)', 'translateY(0)'], opacity: [0.65, 1] },
      { duration: 220, easing: 'ease-out' },
    );
    return () => enter?.cancel();
  }, [newestId, reducedMotion]);

  const hasNewCodes = codes.some(code => !frozenIds.includes(code.id));

  const panelProps = {
    collisionPadding: 10,
    onCloseAutoFocus(event: Event) {
      // The inbox drawer takes focus itself. Escape still returns to the bell.
      if (openingInbox.current) event.preventDefault();
    },
  };

  return (
    <Popover open={open} onOpenChange={next => {
      if (next) {
        openingInbox.current = false;
        refreshCodes();
        refresh(false);
      }
      setOpen(next);
    }}>
      <PopoverTrigger asChild>
        <button type="button" className="op-notice-bell" data-has-mail={items.length > 0 || undefined} aria-label={`查看实时新信通知，${unread} 条未看通知`}>
          <Bell ref={bell} size={17} strokeWidth={1.7} aria-hidden="true" />
          {unread > 0 && <span aria-hidden="true" title={`${unread} 条未看通知`}>{badge}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent
        {...panelProps}
        align="end"
        sideOffset={8}
        aria-labelledby={headingId}
        className="op-notices flex flex-col overflow-hidden p-0"
      >
        <div className="op-notices-head">
          <h2 id={headingId} className="text-sm font-semibold">新信通知</h2>
          {items.length > 0 && (
            <>
              <span role="status" className="op-notices-count" title={unread ? `${unread} 条未看通知` : undefined}>
                {unread ? `${badge} 条未看通知` : '通知已看完'}
              </span>
              <NoticeBulkAction />
            </>
          )}
        </div>
        {frozenIds.length > 0 || hasNewCodes || unavailable ? (
          <section className="op-codes" aria-label="最近验证码">
            <div className="op-codes-head">
              <span className="op-codes-title">最近验证码</span>
              <span className="op-codes-hint" role="status">
                {unavailable ? '暂时无法更新' : hasNewCodes ? '有新验证码' : more ? '仅显示最近记录' : ''}
              </span>
              <button type="button" className="op-codes-refresh" onClick={() => { refreshCodes(); refresh(false); }}>
                更新
              </button>
            </div>
            {frozenIds.length > 0 && (
              <ul className="op-codes-list">
                {frozenIds.map(id => {
                  const item = codes.find(code => code.id === id);
                  return (
                    <li key={id} className="op-code-item">
                      {item ? <CodeRow item={item} onOpen={closeForInbox} /> : <div className="op-code-unavailable">此条已不在展示范围</div>}
                    </li>
                  );
                })}
                <ListHoverPill tag="li" selector=".op-code-row" />
              </ul>
            )}
          </section>
        ) : null}
        <NotificationList firstRow={firstRow} onOpen={closeForInbox} />
        <div className="op-notices-pref">
          <label
            htmlFor={prefId}
            className="op-notices-pref-row"
            data-checked={hideDetails}
          >
            <span className="op-notices-pref-icon" aria-hidden="true">
              <EyeOff size={15} strokeWidth={1.7} />
            </span>
            <span className="op-notices-pref-copy">
              <span className="op-notices-pref-title">隐藏通知详情</span>
              <span id={prefDescId} className="op-notices-pref-desc">
                总览、收件箱和通知隐藏来信详情。验证码仅显示平台、备注和脱敏邮箱。
              </span>
            </span>
            <Switch
              id={prefId}
              checked={hideDetails}
              onCheckedChange={(checked) => setHideDetails(Boolean(checked))}
              className="op-notices-switch"
              aria-label="隐藏通知详情"
              aria-describedby={prefDescId}
            />
          </label>
        </div>
      </PopoverContent>
    </Popover>
  );
});
