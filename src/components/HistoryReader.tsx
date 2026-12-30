import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, ChevronUp, Inbox, LoaderCircle, MailWarning, X } from 'lucide-react';
import { mailCache, type CachedMailContent } from '@/lib/mailCache';
import { checkDetailTarget, fetchPreviewContent } from '@/lib/mailPreview';
import { messageKey, type InboxItem, type MailDirection } from '@/lib/inboxHistory';
import { Button } from '@/components/ui/button';
import { MailArtwork } from './MailArtwork';
import { InboxReader } from './InboxReader';
import { InlineCopyButton } from './InlineCopyButton';
import { ConsoleEmptyState } from './ConsoleEmptyState';
import { ConfirmDialog } from './ConfirmDialog';

type LetterProps = {
  item: InboxItem;
  busy: boolean;
  onRead: (item: InboxItem) => void;
  onDelete: (item: InboxItem) => Promise<void>;
};

// Allow short bursts of arrow presses to settle before creating sandboxed
// documents. The normal single-click path and text-only messages have no wait.
const HTML_SETTLE_MS = 96;
type SwitchClock = { current: { key: string; at: number } | null };

// Keyed by delivery, not message ID alone. Dispose of the body, iframe, copy
// feedback and pending request together before displaying a new recipient.
const Letter = memo(function Letter({ item, busy, onRead, onDelete, clock }: LetterProps & { clock: SwitchClock }) {
  const { address, id, alias_id: aliasId } = item;
  const key = messageKey(item);
  const [content, setContent] = useState<CachedMailContent | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [mode, setMode] = useState<'html' | 'text'>('html');
  const opened = useRef(false);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const start = performance.now();
    const last = clock.current;
    const burst = last && last.key !== key && start - last.at < 150;
    clock.current = { key, at: start };
    let timer: number | undefined;
    const load = async () => {
      const next = mailCache.get(address, id) ?? (await mailCache.load(
        address, id, shared => fetchPreviewContent(address, id, shared, aliasId), { signal }
      )).content;
      if (signal.aborted) return;
      // Other consumers share the address cache. Check alias membership on hits too.
      checkDetailTarget(next.detail, address, id, aliasId);
      const remaining = HTML_SETTLE_MS - (performance.now() - start);
      if (burst && next.detail.has_html && next.html && remaining > 0) {
        // Count network time toward settling. Don't mark skipped letters read.
        timer = window.setTimeout(() => setContent(next), remaining);
      } else {
        setContent(next);
      }
    };
    void load().catch(err => {
      if (signal.aborted) return;
      mailCache.invalidateMessage(address, id);
      setError(err instanceof Error && err.message ? err.message : '读取邮件失败');
    });
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [address, id, aliasId, attempt, clock, key]);

  useEffect(() => {
    if (!content || opened.current) return;
    opened.current = true;
    onRead(item);
  }, [content, item, onRead]);

  if (error) return (
    <div className="history-reader-state" role="alert">
      <ConsoleEmptyState icon={<MailWarning />} title="无法读取邮件" description={error}
        actions={<Button type="button" variant="outline" size="xs"
          onClick={() => { setError(''); setAttempt(n => n + 1); }}>重试</Button>} />
    </div>
  );

  // The selected header is available immediately. Never keep the previous
  // message or its code on screen while the next request is outstanding.
  const detail = content?.detail ?? {
    ...item, to: address, otp: '', text: '', has_html: false, html_url: '', attachments: [],
  };
  return (
    <>
      <InboxReader embedded address={address} detail={detail} loading={!content}
        html={content?.html ?? ''} htmlPending={false} viewMode={mode} onViewMode={setMode}
        canDelete={!!content && !busy} onDelete={() => setConfirm(true)} />
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="删除邮件"
        description={`确定删除这封邮件吗？\n${detail.subject || '（无主题）'}`}
        destructive confirmLabel="删除" onConfirm={() => onDelete(item)} />
    </>
  );
});

type ReaderProps = Omit<LetterProps, 'item'> & {
  item: InboxItem | null;
  previous: boolean;
  next: boolean;
  crossing?: MailDirection;
  onNavigate: (direction: MailDirection) => void;
  onClose: () => void;
  hidden: boolean;
  mobile: boolean;
};

export function HistoryReader({ item, previous, next, crossing, onNavigate, onClose, hidden, mobile, ...actions }: ReaderProps) {
  const clock = useRef<SwitchClock['current']>(null);
  const back = useRef<HTMLButtonElement>(null);
  const active = !!item;
  useLayoutEffect(() => {
    if (!active) clock.current = null;
    if (active && mobile) {
      back.current?.focus({ preventScroll: true });
    }
  }, [active, mobile]);
  return (
    <section id="inbox-reader" className="console-list-panel history-reader mail-page"
      aria-label="阅读邮件" data-active={active || undefined}>
      <div className="history-reader-bar">
        {item ? (
          <>
            <Button type="button" ref={back} size="icon-xs" variant="ghost"
              aria-label="返回列表" title="返回列表" className="history-reader-back" onClick={onClose}>
              <ArrowLeft className="history-back-arrow" /><X className="history-back-close" />
            </Button>
            <div className="history-recipient">
              <Inbox aria-hidden="true" size={14} />
              <bdi className="truncate" title={item.address} dir="ltr">{item.address}</bdi>
              <InlineCopyButton key={item.address} variant="ghost" label="复制收件地址" value={item.address} />
            </div>
            {([-1, 1] as const).map(direction => {
              const label = direction === -1 ? '上一封' : '下一封';
              const Arrow = direction === -1 ? ChevronUp : ChevronDown;
              return (
                <Button key={direction} type="button" size="icon-xs" variant="ghost" aria-label={label} title={label}
                  disabled={direction === -1 ? !previous : !next} aria-disabled={!!crossing || undefined}
                  aria-busy={crossing === direction || undefined} onClick={() => !crossing && onNavigate(direction)}>
                  {crossing === direction ? <LoaderCircle className="motion-safe:animate-spin" /> : <Arrow />}
                </Button>
              );
            })}
          </>
        ) : <h2 className="font-semibold">邮件详情</h2>}
      </div>
      {item ? (
        <Letter key={JSON.stringify([messageKey(item), item.address, item.is_vaulted])} item={item} clock={clock} {...actions} />
      ) : (
        <div className="history-reader-state">
          <MailArtwork kind="tray" />
          <h3 className="text-sm font-semibold">{hidden ? '已隐藏来信详情' : '选择一封邮件阅读'}</h3>
          {!hidden && <p className="text-xs text-[var(--op-text-3)]">列表中按 <kbd>↑</kbd> <kbd>↓</kbd> 切换邮件</p>}
        </div>
      )}
    </section>
  );
}
