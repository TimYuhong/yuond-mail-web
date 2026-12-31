import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Mail, RefreshCw, X } from 'lucide-react';
import { useAuthCore } from '@/context/AuthContext';
import { foldHeight, trackFold, useMailPreviewRows } from './useMailPreviewRows';
import { MailCode } from './MailCode';
import { TableCell, TableRow } from '@/components/ui/table';
import { formatShortTime } from '@/lib/format';
import { parseSender } from '@/lib/mailSender';
import { useLatestMail } from './useLatestMail';

interface PreviewProps {
  address: string;
  aliasId: number;
  vaulted: boolean;
  rowId?: number;
  openingHeight: number;
  inboxOpen: boolean;
  colSpan: number;
  inert?: boolean;
  reducedMotion: boolean;
  onOpen: (messageId: number) => void;
  onClose: () => void;
}

const overlaySelector =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]';

// The two native animations share a timeline so switching rows does not
// bounce the table. Only the fold changes height, never the text or code.
const previewFold = { duration: 240, easing: 'cubic-bezier(.24,.8,.25,1)' };
const mailIcon = <Mail className="latest-mail-icon" size={16} strokeWidth={1.7} aria-hidden="true" />;

// The vault has a nested, flex-sized scrollport. Without an upper bound
// Chromium measures the entire table twice per height change. Only cap an
// already overflowing list, and only while a fold is actually moving.
const movingPorts = new WeakMap<HTMLElement, Animation>();
function boundScrollport(element: HTMLElement) {
  const port = element.closest<HTMLElement>('.vault-table-frame > [data-slot="table-container"]');
  if (!port) return;
  // Full batches already have a definite scrollport on short screens.
  // Avoid any synchronous height reads in this common path.
  if (port.closest('.vault-table-panel[data-full-batch]') && window.innerHeight <= 1200) return;
  if (!movingPorts.has(port)) {
    if (port.scrollHeight <= port.clientHeight + 1) return;
    // A custom property inherited by every row forced style recalculation
    // throughout the table at both ends of each animation.
    port.style.maxHeight = port.getBoundingClientRect().height + 'px';
  }
  return port;
}

function releaseAfterFold(port: HTMLElement, animation: Animation) {
  movingPorts.set(port, animation);
  const release = () => {
    if (movingPorts.get(port) !== animation) return;
    movingPorts.delete(port);
    port.style.removeProperty('max-height');
  };
  animation.finished.then(release, release);
}

function animateFold(element: HTMLElement, from: number, to: number) {
  const closing = to === 0;
  // Read the short vault before changing its height or starting the WAAPI fold.
  const port = boundScrollport(element);
  if (!closing) element.style.height = to + 'px';
  const animation = element.animate([
    { height: from + 'px', ...(closing && { opacity: 1 }) },
    { height: to + 'px', ...(closing && { opacity: 0 }) },
  ], { ...previewFold, fill: closing ? 'forwards' : 'none' });
  // ResizeObserver already runs in the rendering phase. Anchor both sides
  // here, rather than waiting for another animation frame to start them.
  const now = element.ownerDocument.timeline.currentTime;
  if (now !== null) animation.startTime = now;
  trackFold(element, animation, from, to);
  if (port) releaseAfterFold(port, animation);
  return animation;
}

function MailPreviewFold({
  openingHeight, reducedMotion, children,
}: Pick<PreviewProps, 'openingHeight' | 'reducedMotion'> & { children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = content.current!;
    const fold = panel.parentElement!;
    if (reducedMotion) return;
    let animation: Animation | undefined;
    let target = openingHeight;
    // Observe the natural size, not the animated box. This also covers a
    // late code, wrapping error or orientation change without rerendering.
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.ceil(entry.contentRect.height);
      if (next === target || next === 0) return;
      const from = animation?.playState === 'running' ? foldHeight(fold) : target;
      target = next;
      animation?.cancel();
      animation = animateFold(fold, from, next);
    });
    observer.observe(panel);
    return () => {
      observer.disconnect();
      animation?.cancel();
    };
  }, [openingHeight, reducedMotion]);

  return (
    <div className="latest-preview-motion overflow-hidden" style={{ height: reducedMotion ? 'auto' : openingHeight }}>
      <div ref={content} className="flow-root">{children}</div>
    </div>
  );
}

function DelayedLoadingHint({ text }: { text: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 160);
    return () => window.clearTimeout(timer);
  }, []);
  return visible ? text : null;
}

interface PreviewPanelProps extends Pick<PreviewProps, 'inboxOpen' | 'inert' | 'onOpen' | 'onClose'> {
  mail: { id: number; otp: string } | null;
  loading: boolean;
  error: string | null;
  triggerId: string;
  aliasRowId?: number;
  onRefresh: () => void;
  onDrawerClose?: () => void;
  loadingText: string;
  emptyText?: string;
  closeLabel: string;
  children: ReactNode;
}

// Latest and historical messages share one set of actions and keyboard behavior.
export function MailPreviewPanel({
  mail, loading, error, triggerId, aliasRowId, inboxOpen, inert, onOpen, onClose, onRefresh,
  onDrawerClose, loadingText, emptyText, closeLabel, children,
}: PreviewPanelProps) {
  const panel = useRef<HTMLDivElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(inboxOpen);
  const openedHere = useRef(false);
  const restoreFocus = useRef(false);
  const otp = mail?.otp?.trim();

  useLayoutEffect(() => {
    const closed = wasOpen.current && !inboxOpen;
    wasOpen.current = inboxOpen;
    if (!closed) return;
    restoreFocus.current = openedHere.current;
    openedHere.current = false;
    onDrawerClose?.();
  }, [inboxOpen, onDrawerClose]);

  useEffect(() => {
    if (!restoreFocus.current || inboxOpen || loading) return;
    let frame: number;
    const canRestore = () =>
      document.activeElement === document.body ||
      document.activeElement?.matches('header h1[tabindex="-1"]');
    const restore = () => {
      const overlay = document.querySelector(overlaySelector);
      restoreFocus.current = false;
      if (inert || !canRestore() || overlay) return;
      const target = openButton.current ?? document.getElementById(triggerId);
      target?.focus({ preventScroll: true });
    };
    const waitForSheet = () => {
      const overlay = document.querySelector(overlaySelector);
      if (
        overlay?.matches('[role="dialog"][data-state="closed"]') &&
        (canRestore() || overlay.contains(document.activeElement))
      ) {
        const animating = overlay.getAnimations().some((animation) => animation.playState === 'running');
        frame = requestAnimationFrame(animating ? waitForSheet : restore);
        return;
      }
      // Let the overlay restore its trigger (or the header fallback) first.
      if (overlay || !canRestore()) {
        restoreFocus.current = false;
        return;
      }
      frame = requestAnimationFrame(restore);
    };
    frame = requestAnimationFrame(waitForSheet);
    return () => cancelAnimationFrame(frame);
  }, [triggerId, inboxOpen, inert, loading]);

  useEffect(() => {
    if (inert || inboxOpen) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return;
      const target = event.target;
      if (!(target instanceof Element) || document.querySelector(overlaySelector)) return;
      if (target.closest('input,textarea,select,[contenteditable="true"]')) return;
      if (
        target !== document.body &&
        !panel.current?.contains(target) &&
        !target.closest(`#${triggerId}`) &&
        !(aliasRowId && (target.matches(`[data-alias-row="${aliasRowId}"]`) || target.closest(`#alias-more-${aliasRowId}`)))
      ) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [triggerId, aliasRowId, inboxOpen, inert, onClose]);

  return (
    <div className="latest-mail-preview" ref={panel} data-loading={loading || undefined}>
      {mailIcon}
      {mail ? (
        <div className="latest-mail-info" aria-live="polite" aria-atomic="true">
          {children}
        </div>
      ) : (
        <div className="latest-mail-status" role={error ? 'alert' : 'status'} aria-busy={loading}>
          {error || (loading ? <DelayedLoadingHint text={loadingText} /> : emptyText)}
        </div>
      )}
      <div className="latest-mail-actions">
        {mail ? (
          <>
            {otp && <MailCode key={mail.id} code={otp} messageId={mail.id} />}
            <button
              ref={openButton}
              type="button"
              className="latest-mail-open"
              aria-label="查看邮件"
              onClick={() => {
                openedHere.current = true;
                onOpen(mail.id);
              }}
            >
              查看邮件 <ArrowRight size={14} aria-hidden="true" />
            </button>
          </>
        ) : (
          <button
            type="button"
            className="latest-mail-refresh"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {error ? '重试' : '刷新'}
          </button>
        )}
      </div>
      <button type="button" className="latest-mail-close" aria-label={closeLabel} onClick={onClose}>
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}

type Mailbox = { id: number; alias_id?: number; address: string };

// All three lists share the same drawer hand-off and exit animation. Never
// confuse a vault row's own id (selection) with the alias id (mail access).
export function useMailboxPreview(items: readonly Mailbox[], reducedMotion: boolean, vaulted = false) {
  const { openInbox, inboxTarget } = useAuthCore();
  const {
    colSpan, headerRef, expandedAliasId, exits, openingHeight,
    toggleLatestPreview, closeLatestPreview, dismissPreview, finishClosing,
  } = useMailPreviewRows(items, reducedMotion);

  function renderPreview(item: Mailbox, inert?: boolean) {
    if (expandedAliasId === item.id) {
      const aliasId = vaulted ? item.alias_id : item.id;
      if (aliasId === undefined) return null;
      const inboxOpen = !!inboxTarget && Boolean(inboxTarget.isVaulted) === vaulted &&
        inboxTarget.address.trim().toLowerCase() === item.address.trim().toLowerCase();
      return (
        <LatestMailPreview key={item.address} address={item.address} aliasId={aliasId}
          rowId={item.id} vaulted={vaulted} inboxOpen={inboxOpen} inert={inert}
          colSpan={colSpan} openingHeight={openingHeight} reducedMotion={reducedMotion}
          onOpen={messageId => openInbox(item.address, vaulted, messageId)} onClose={dismissPreview} />
      );
    }
    if (!exits.length) return null;
    const closing = exits.find(row => row.id === item.id);
    return closing && <ClosingPreviewRow colSpan={colSpan} rowId={item.id}
      height={closing.height} reducedMotion={reducedMotion} onFinish={finishClosing} />;
  }

  return { colSpan, headerRef, expandedAliasId, toggleLatestPreview, closeLatestPreview, renderPreview };
}

export function LatestMailPreview({
  address, aliasId, vaulted, rowId = aliasId, openingHeight, inboxOpen, inert, reducedMotion, onOpen, onClose, colSpan,
}: PreviewProps) {
  const { message, loading, error, refresh, sseConnected } = useLatestMail(address, aliasId, vaulted);
  const mail = error ? null : message;
  const sender = parseSender(mail?.from ?? '');

  return (
    <TableRow
      id={`latest-preview-${aliasId}`}
      className="aliases-r51-preview-row"
      aria-label={`最新来信 ${address}`}
      inert={inert}
    >
      <TableCell colSpan={colSpan} className="aliases-r51-preview-cell">
        <MailPreviewFold
          openingHeight={openingHeight}
          reducedMotion={reducedMotion}
        >
          <MailPreviewPanel
            mail={mail}
            loading={loading}
            error={error}
            triggerId={`alias-preview-trigger-${rowId}`}
            aliasRowId={rowId}
            inboxOpen={inboxOpen}
            inert={inert}
            onOpen={onOpen}
            onClose={onClose}
            onRefresh={() => refresh()}
            onDrawerClose={() => refresh('drawer')}
            loadingText="正在读取最新来信…"
            emptyText={sseConnected ? '暂无来信 · 实时接收中' : '暂无来信 · 实时连接未建立'}
            closeLabel="收起最新来信"
          >
            {mail && (
              <>
                <div key={`from-${mail.id}`} className="latest-mail-byline">
                  <strong title={sender.full} dir="auto">
                    {sender.name || sender.email || sender.full || '未知发件人'}
                  </strong>
                  <time dateTime={mail.received_at} title={mail.received_at}>
                    {formatShortTime(mail.received_at)}
                  </time>
                </div>
                <span key={`subject-${mail.id}`} className="latest-mail-subject" title={mail.subject} dir="auto">
                  {mail.subject || '无主题'}
                </span>
              </>
            )}
          </MailPreviewPanel>
        </MailPreviewFold>
      </TableCell>
    </TableRow>
  );
}

// The departing row retains only its measured height, never mail data or controls.
export function ClosingPreviewRow({
  rowId, height, reducedMotion, onFinish, colSpan,
}: { rowId: number; height: number; reducedMotion: boolean; onFinish: (rowId: number) => void; colSpan: number }) {
  const fold = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (reducedMotion) {
      onFinish(rowId);
      return;
    }
    // Start in the same ResizeObserver delivery as the incoming row. Starting
    // at commit instead could shrink the old fold a frame before the new one.
    const element = fold.current!;
    let animation: Animation | undefined;
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      animation = animateFold(element, height, 0);
      animation.onfinish = () => onFinish(rowId);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (animation) {
        animation.onfinish = null;
        animation.cancel();
      }
    };
  }, [height, reducedMotion, onFinish, rowId]);

  return (
    <TableRow className="aliases-r51-preview-row" inert aria-hidden="true">
      <TableCell colSpan={colSpan} className="aliases-r51-preview-cell">
        <div
          ref={fold}
          id={`closing-preview-${rowId}`}
          className="latest-preview-motion overflow-hidden"
          style={{ height }}
        >
          <div
            className="latest-mail-preview latest-mail-fold"
            style={{ height: `calc(${height}px - 2 * var(--preview-gap))` }}
          >
            {mailIcon}
          </div>
        </div>
      </TableCell>
    </TableRow>
  );
}
