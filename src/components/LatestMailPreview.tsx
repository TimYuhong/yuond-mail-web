import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Copy } from 'lucide';
import { ArrowRight, Mail, RefreshCw, X } from 'lucide-react';
import { motion } from 'motion/react';
import { useMatch } from 'react-router-dom';
import MorphIcon from '@/components/MorphIcon';
import { TableCell, TableRow } from '@/components/ui/table';
import { copyText, formatShortTime } from '@/lib/format';
import { parseSender } from '@/lib/mailSender';
import { useLatestMail } from './useLatestMail';

interface PreviewProps {
  address: string;
  aliasId: number;
  inboxOpen: boolean;
  colSpan?: number;
  inert?: boolean;
  reducedMotion: boolean;
  onOpen: (messageId: number) => void;
  onClose: () => void;
}

const overlaySelector =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]';

function revealPreview(panel: HTMLElement) {
  const table = panel.closest<HTMLElement>('[data-slot="table-container"]');
  if (!table) return;
  const footer = table.parentElement?.querySelector('.op-table-footer');
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const bottom = Math.min(
    top + (viewport?.height ?? window.innerHeight),
    footer?.getBoundingClientRect().top ?? Infinity
  );
  const workspace = table.closest<HTMLElement>('.yuond-workspace-scroll');
  const bounds = table.getBoundingClientRect();
  const visibleTop = Math.max(top, workspace?.getBoundingClientRect().top ?? top);
  const visibleBottom = Math.min(bottom, workspace?.getBoundingClientRect().bottom ?? bottom);
  const offset = (start: number, end: number) => {
    const rect = panel.getBoundingClientRect();
    if (rect.top < start) return rect.top - start;
    return Math.min(rect.top - start, Math.max(0, rect.bottom - end));
  };

  // Respect the sticky footer even when the table itself has no scroll range.
  const tableTop = Math.max(visibleTop, bounds.top);
  const tableBottom = Math.min(visibleBottom, bounds.top + table.clientHeight);
  if (tableBottom > tableTop) table.scrollTop += offset(tableTop, tableBottom);
  if (workspace && workspace.scrollHeight > workspace.clientHeight) {
    workspace.scrollTop += offset(visibleTop, visibleBottom);
  }
  const remaining = offset(top, bottom);
  if (Math.abs(remaining) >= 1) window.scrollBy({ top: remaining, behavior: 'instant' });
}

function PreviewCode({ code, messageId }: { code: string; messageId: number }) {
  const [feedback, setFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');
  const currentId = useRef<number | null>(null);
  const reset = useRef<number | undefined>(undefined);
  const icon = feedback === 'copied' ? Check : feedback === 'failed' ? CircleAlert : Copy;
  const action = feedback === 'copied' ? '已复制' : feedback === 'failed' ? '重试' : '复制';

  useLayoutEffect(() => {
    currentId.current = messageId;
    return () => {
      currentId.current = null;
      window.clearTimeout(reset.current);
    };
  }, [messageId]);

  const copy = async () => {
    const ok = await copyText(code);
    if (currentId.current !== messageId) return;
    window.clearTimeout(reset.current);
    setFeedback(ok ? 'copied' : 'failed');
    reset.current = window.setTimeout(() => setFeedback('idle'), 1800);
  };

  return (
    <>
      <button
        type="button"
        className="latest-mail-otp"
        onClick={copy}
        data-copy-state={feedback}
        title={feedback === 'failed' ? '复制失败，请重试' : undefined}
        aria-label={`复制验证码 ${code}`}
      >
        <span className="latest-mail-otp-label">验证码</span>
        <code>{code}</code>
        <span className="latest-mail-otp-action" aria-hidden="true">
          {action}
          <MorphIcon icon={icon} size={14} className="size-3.5" />
        </span>
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {feedback === 'copied' ? '验证码已复制' : feedback === 'failed' ? '验证码复制失败' : ''}
      </span>
    </>
  );
}

function DelayedLoadingHint() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 160);
    return () => window.clearTimeout(timer);
  }, []);
  return visible ? '正在读取最新来信…' : null;
}

export function LatestMailPreview({
  address, aliasId, inboxOpen, inert, reducedMotion, onOpen, onClose, colSpan = 8,
}: PreviewProps) {
  const vaulted = Boolean(useMatch('/vault'));
  const { message, loading, error, refresh, sseConnected } = useLatestMail(address, aliasId, vaulted);
  const panel = useRef<HTMLDivElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(inboxOpen);
  const openedHere = useRef(false);
  const restoreFocus = useRef(false);
  const revealed = useRef(false);
  const [expanded, setExpanded] = useState(reducedMotion);
  const mail = error ? null : message;
  const sender = parseSender(mail?.from ?? '');
  const otp = mail?.otp?.trim();

  useLayoutEffect(() => {
    const closed = wasOpen.current && !inboxOpen;
    wasOpen.current = inboxOpen;
    if (!closed) return;
    restoreFocus.current = openedHere.current;
    openedHere.current = false;
    // Auth already invalidated this address when closing the drawer.
    refresh('drawer');
  }, [inboxOpen, refresh]);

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
      const target = openButton.current ?? document.getElementById(`alias-preview-trigger-${aliasId}`);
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
  }, [aliasId, inboxOpen, inert, loading]);

  useLayoutEffect(() => {
    if (revealed.current || loading || (!expanded && !reducedMotion)) return;
    const frame = requestAnimationFrame(() => {
      if (!panel.current) return;
      revealed.current = true;
      revealPreview(panel.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, loading, reducedMotion]);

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
        !target.matches(`[data-alias-row="${aliasId}"]`) &&
        !target.closest(`#alias-preview-trigger-${aliasId}, #alias-more-${aliasId}`)
      ) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [aliasId, inboxOpen, inert, onClose]);

  return (
    <TableRow
      id={`latest-preview-${aliasId}`}
      className="aliases-r51-preview-row"
      aria-label={`最新来信 ${address}`}
      inert={inert}
    >
      <TableCell colSpan={colSpan} className="aliases-r51-preview-cell">
        <motion.div
          className="latest-preview-motion overflow-hidden"
          initial={reducedMotion ? false : { height: 0 }}
          animate={{ height: 'auto' }}
          transition={{ duration: reducedMotion ? 0 : 0.12, ease: 'easeOut' }}
          onAnimationComplete={() => setExpanded(true)}
        >
          <div className="latest-mail-preview" ref={panel}>
            <Mail className="latest-mail-icon" size={16} strokeWidth={1.7} aria-hidden="true" />
            {mail ? (
              <div className="latest-mail-info" aria-live="polite" aria-atomic="true">
                <div className="latest-mail-byline">
                  <strong title={sender.full} dir="auto">
                    {sender.name || sender.email || sender.full || '未知发件人'}
                  </strong>
                  <time dateTime={mail.received_at} title={mail.received_at}>
                    {formatShortTime(mail.received_at)}
                  </time>
                </div>
                <span className="latest-mail-subject" title={mail.subject} dir="auto">
                  {mail.subject || '无主题'}
                </span>
              </div>
            ) : (
              <div className="latest-mail-status" role={error ? 'alert' : 'status'} aria-busy={loading}>
                {error || (loading ? <DelayedLoadingHint /> : '暂无来信')}
                {!error && !loading && (sseConnected ? ' · 实时接收中' : ' · 实时连接未建立')}
              </div>
            )}
            <div className="latest-mail-actions">
              {mail ? (
                <>
                  {otp && <PreviewCode key={mail.id} code={otp} messageId={mail.id} />}
                  <button
                    ref={openButton}
                    type="button"
                    className="latest-mail-open"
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
                  onClick={() => {
                    revealed.current = false;
                    refresh();
                  }}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {error ? '重试' : '刷新'}
                </button>
              )}
            </div>
            <button type="button" className="latest-mail-close" aria-label="收起最新来信" onClick={onClose}>
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </motion.div>
      </TableCell>
    </TableRow>
  );
}

// The departing row retains only its measured height, never mail data or controls.
export function ClosingPreviewRow({
  height, reducedMotion, onFinish, colSpan = 8,
}: { height: number; reducedMotion: boolean; onFinish: () => void; colSpan?: number }) {
  return (
    <TableRow className="aliases-r51-preview-row" inert aria-hidden="true">
      <TableCell colSpan={colSpan} className="aliases-r51-preview-cell">
        <motion.div
          className="latest-preview-motion overflow-hidden"
          initial={{ height }}
          animate={{ height: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.16, ease: 'easeInOut' }}
          onAnimationComplete={onFinish}
        />
      </TableCell>
    </TableRow>
  );
}
