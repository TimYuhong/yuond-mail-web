import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Check, Copy } from 'lucide';
import { Copy as CopyOutline, Check as CheckOutline } from 'lucide-react';
import { sharedImport } from '../lib/lazyStyles';
import { useAuthCore, useRecentCodes } from '../context/AuthContext';
import type { RecentCode } from '../lib/recentCodes';
import { formatShortTime } from '../lib/format';
import { accountDotStyle } from '../pages/accountDotStyle';
import './code-row.css';

// CodeRow also belongs to the initial shell. The spring engine is shared
// with the reader and only needed once a code is actually on screen.
const loadMorph = sharedImport(() => import('@/components/MorphIcon'));

function CodeCopyIcon({ copied }: { copied: boolean }) {
  const [MorphIcon, setIcon] = useState<typeof import('@/components/MorphIcon').default>();
  useEffect(() => {
    // A late import would mount directly on Check and interrupt the fallback.
    // Let this copy finish before upgrading the icon for the next one.
    if (MorphIcon || copied) return;
    let current = true;
    void loadMorph().then(module => {
      if (current) setIcon(() => module.default);
    }, () => { /* Clipboard and status feedback remain usable offline. */ });
    return () => { current = false; };
  }, [MorphIcon, copied]);
  if (MorphIcon) return <MorphIcon icon={copied ? Check : Copy} size={15} />;
  return (
    <>
      <CopyOutline size={15} strokeWidth={1.75} />
      <CheckOutline size={15} strokeWidth={1.75} />
    </>
  );
}

type CodeRowProps = {
  item: RecentCode;
  compact?: boolean;
  onOpen?: () => void;
  onCopyActive?: (active: boolean) => void;
};

function isExpiredAt(expiresAt: number): boolean {
  return !Number.isFinite(expiresAt) || Date.now() >= expiresAt;
}

export function CodeRow({ item, compact = false, onOpen, onCopyActive }: CodeRowProps) {
  const { hideDetails, openInbox, dismissArrival } = useAuthCore();
  const { codes, copyCode } = useRecentCodes();
  const [revealed, setRevealed] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'pending' | 'copied'>('idle');
  const copied = copyState === 'copied';
  const active = copyState !== 'idle';
  // A tap need not set :focus-visible. Keep the compact target stable through
  // server verification and the shared copy-to-check animation.
  useLayoutEffect(() => {
    if (!onCopyActive || !active) return;
    onCopyActive(true);
    return () => onCopyActive(false);
  }, [active, onCopyActive]);

  const exists = codes.some(code => code.id === item.id && code.otp === item.otp);
  const rowInvalid = !exists || isExpiredAt(item.expiresAt);
  const copyDisabled = rowInvalid || !item.otp;

  const holdTimer = useRef<number | undefined>(undefined);
  const holdEvents = useRef<AbortController | null>(null);
  const suppressOpen = useRef(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  const copySeq = useRef(0);
  const copyLock = useRef<{ id: string; otp: string } | null>(null);
  const codesRef = useRef(codes);
  const latestRef = useRef({ id: item.id, otp: item.otp });
  codesRef.current = codes;
  latestRef.current = { id: item.id, otp: item.otp };

  useEffect(() => {
    copySeq.current += 1;
    setCopyState('idle');
    window.clearTimeout(copiedTimer.current);
    return () => window.clearTimeout(copiedTimer.current);
  }, [item.id, item.otp]);

  useEffect(() => () => {
    copySeq.current += 1;
    window.clearTimeout(copiedTimer.current);
  }, []);

  const stopHold = useCallback((resetClick = false) => {
    holdEvents.current?.abort();
    holdEvents.current = null;
    if (holdTimer.current !== undefined) {
      window.clearTimeout(holdTimer.current);
      holdTimer.current = undefined;
    }
    setRevealed(false);
    if (resetClick) suppressOpen.current = false;
  }, []);

  useEffect(() => {
    stopHold(true);
    copyLock.current = null;
  }, [hideDetails, item.id, item.otp, stopHold]);

  useEffect(() => () => {
    holdEvents.current?.abort();
    window.clearTimeout(holdTimer.current);
  }, []);

  function startHold(event: ReactPointerEvent<HTMLButtonElement>) {
    if (rowInvalid || !event.isPrimary || compact) return;
    if (!item.address || item.address === item.maskedAddress) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    stopHold(true);
    // Only the pressed row needs document-level release/cancel handling.
    const events = new AbortController();
    holdEvents.current = events;
    const { signal } = events;
    const cancel = () => stopHold(true);
    window.addEventListener('pointerup', () => stopHold(), { signal });
    window.addEventListener('pointercancel', cancel, { signal });
    window.addEventListener('blur', cancel, { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); }, { signal });
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = undefined;
      suppressOpen.current = true;
      setRevealed(true);
    }, 380);
  }

  function handleOpen() {
    if (suppressOpen.current) {
      suppressOpen.current = false;
      return;
    }
    if (rowInvalid || !item.address || isExpiredAt(item.expiresAt)) return;
    stopHold();
    onOpen?.();
    dismissArrival();
    openInbox(item.address, item.isVaulted, item.messageId);
  }

  function handleCopyPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    copyLock.current = { id: item.id, otp: item.otp };
  }

  function handleCopy(event: ReactMouseEvent<HTMLButtonElement>) {
    const lock = copyLock.current;
    copyLock.current = null;
    if (event.detail !== 0 && (!lock || lock.id !== item.id || lock.otp !== item.otp)) return;
    if (copyDisabled || copyState === 'pending' || isExpiredAt(item.expiresAt)) return;
    const current = codesRef.current.find(code => code.id === item.id);
    if (!current || current.otp !== item.otp) return;
    const target = item;
    const seq = ++copySeq.current;
    window.clearTimeout(copiedTimer.current);
    setCopyState('pending');
    void Promise.resolve(copyCode(target)).then(ok => {
      if (seq !== copySeq.current) return;
      const latest = latestRef.current;
      if (latest.id !== target.id || latest.otp !== target.otp) return;
      if (!ok || isExpiredAt(target.expiresAt) ||
          !codesRef.current.some(code => code.id === target.id && code.otp === target.otp)) {
        setCopyState('idle');
        return;
      }
      setCopyState('copied');
      copiedTimer.current = window.setTimeout(() => setCopyState('idle'), 1500);
    });
  }

  const showFullAddress = revealed && !rowInvalid;
  const displayCode = hideDetails || rowInvalid || !item.otp ? '••••••' : item.otp;
  const receivedAt = Number.isFinite(item.receivedMs) ? new Date(item.receivedMs) : null;
  const timeIso = receivedAt && !Number.isNaN(receivedAt.getTime()) ? receivedAt.toISOString() : '';
  const time = !compact && timeIso ? formatShortTime(timeIso) : '';
  const copyLabel = `复制 ${item.platform} ${item.maskedAddress} 验证码`;
  const openLabel = `打开 ${item.platform} ${item.note} ${item.maskedAddress} 邮件`;

  if (rowInvalid) {
    return (
      <div className="op-code-row" data-compact={compact ? 'true' : undefined} data-invalid="true">
        <button type="button" className="op-code-open" disabled aria-label="验证码暂不可用">
          <span className="op-code-placeholder">验证码暂不可用</span>
        </button>
        <button type="button" className="op-code-copy" disabled aria-label="验证码暂不可用">
          <span className="op-code-digits" aria-hidden="true">••••••</span>
          <span className="op-code-action" aria-hidden="true">
            <CopyOutline size={15} strokeWidth={1.75} />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      className="op-code-row"
      data-compact={compact ? 'true' : undefined}
      data-revealed={showFullAddress ? 'true' : undefined}
    >
      <button
        type="button"
        className="op-code-open"
        aria-label={openLabel}
        aria-description={compact ? undefined : '按住可临时查看完整收件邮箱'}
        onPointerDown={startHold}
        onPointerUp={() => stopHold()}
        onPointerCancel={() => stopHold(true)}
        onPointerLeave={() => stopHold(true)}
        onBlur={() => stopHold(true)}
        onContextMenu={event => {
          if (!compact) event.preventDefault();
        }}
        onClick={handleOpen}
      >
        <span className="op-code-line1">
          <span className="op-code-dot" style={accountDotStyle(item.accountId)} aria-hidden="true" />
          <bdi className="op-code-platform">{item.platform || '验证码'}</bdi>
          {time && <time className="op-code-time" dateTime={timeIso}>{time}</time>}
        </span>
        <span className="op-code-line2">
          {item.note && (
            <>
              <span className="op-code-note">{item.note}</span>
              <span className="op-code-sep" aria-hidden="true">·</span>
            </>
          )}
          <bdi className="op-code-address">
            {showFullAddress ? item.address : item.maskedAddress}
          </bdi>
        </span>
      </button>
      <button
        type="button"
        className="op-code-copy"
        disabled={copyDisabled}
        data-copied={copied ? 'true' : undefined}
        aria-busy={copyState === 'pending' || undefined}
        aria-label={copyLabel}
        title={copyLabel}
        onPointerCancel={() => { copyLock.current = null; }}
        onBlur={() => { copyLock.current = null; }}
        onPointerDown={handleCopyPointerDown}
        onClick={handleCopy}
      >
        <span className="op-code-digits" aria-hidden={hideDetails ? 'true' : undefined}>{displayCode}</span>
        <span className="op-code-action" aria-hidden="true">
          <CodeCopyIcon copied={copied} />
        </span>
        <span className="sr-only" role="status">{copied ? '已复制' : ''}</span>
      </button>
    </div>
  );
}
