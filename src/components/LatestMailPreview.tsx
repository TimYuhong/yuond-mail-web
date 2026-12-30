import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Copy } from 'lucide';
import { ArrowRight, Mail, RefreshCw, X } from 'lucide-react';
import { motion, useIsPresent, type HTMLMotionProps } from 'motion/react';
import { useMatch } from 'react-router-dom';
import MorphIcon from '@/components/MorphIcon';
import { TableCell, TableRow } from '@/components/ui/table';
import { copyText, formatShortTime } from '@/lib/format';
import { parseSender } from '@/lib/mailSender';
import { useLatestMail } from './useLatestMail';

interface PreviewProps {
  address: string;
  aliasId: number;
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

// Use the same curve for both rows so their combined height stays steady on a switch.
const previewFold = { duration: 0.265, ease: [0.24, 0.8, 0.25, 1] } as const;

const previewTransition = { height: previewFold, opacity: { duration: 0.18 } } as const;

// Measure the un-clipped contents, including their bottom gap. A late OTP,
// wrapped excerpt or retry can then retarget the current animation in place.
// The animated wrapper never feeds its own height back into this observer.
export function MailPreviewFold({
  openingHeight = 0, reducedMotion, children, ...props
}: Omit<HTMLMotionProps<'div'>, 'children'> & {
  openingHeight?: number;
  reducedMotion: boolean;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState(openingHeight);
  const present = useIsPresent();

  useLayoutEffect(() => {
    const element = content.current;
    if (!element || reducedMotion || !present) return;
    setTarget(element.offsetHeight);
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.height);
      if (next > 0) setTarget(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [present, reducedMotion]);

  return (
    <motion.div
      {...props}
      initial={reducedMotion ? false : { height: openingHeight }}
      animate={{ height: reducedMotion ? 'auto' : target, opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={reducedMotion ? { duration: 0 } : previewTransition}
    >
      <div ref={content} className="flow-root">{children}</div>
    </motion.div>
  );
}

function PreviewCode({ code, messageId }: { code: string; messageId: number }) {
  const [feedback, setFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copySequence = useRef(0);
  const reset = useRef<number | undefined>(undefined);
  const icon = feedback === 'copied' ? Check : feedback === 'failed' ? CircleAlert : Copy;
  const action = feedback === 'copied' ? '已复制' : feedback === 'failed' ? '重试' : '复制';

  useLayoutEffect(() => {
    setFeedback('idle');
    return () => {
      ++copySequence.current;
      window.clearTimeout(reset.current);
    };
  }, [messageId, code]);

  const copy = async () => {
    const attempt = ++copySequence.current;
    const ok = await copyText(code);
    if (copySequence.current !== attempt) return;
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
      <Mail className="latest-mail-icon" size={16} strokeWidth={1.7} aria-hidden="true" />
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
            {otp && <PreviewCode key={mail.id} code={otp} messageId={mail.id} />}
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

export function LatestMailPreview({
  address, aliasId, rowId = aliasId, openingHeight, inboxOpen, inert, reducedMotion, onOpen, onClose, colSpan,
}: PreviewProps) {
  const vaulted = Boolean(useMatch('/vault'));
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
          className="latest-preview-motion overflow-hidden"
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
  return (
    <TableRow className="aliases-r51-preview-row" inert aria-hidden="true">
      <TableCell colSpan={colSpan} className="aliases-r51-preview-cell">
        <motion.div
          id={`closing-preview-${rowId}`}
          className="latest-preview-motion overflow-hidden"
          initial={{ height, opacity: 1 }}
          animate={{ height: 0, opacity: 0 }}
          transition={reducedMotion ? { duration: 0 } : previewTransition}
          onAnimationComplete={() => onFinish(rowId)}
        >
          <div className="latest-mail-preview latest-mail-fold" />
        </motion.div>
      </TableCell>
    </TableRow>
  );
}
