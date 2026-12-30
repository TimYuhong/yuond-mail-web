import { formatUnreadCount } from '@/lib/format';
import { ListHoverPill } from '@/components/ListHoverPill';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { motion } from 'motion/react';
import { ChevronDown, Mail, X } from 'lucide-react';
import { useAuthCore, useRecentCodes, type MailArrival } from '../context/AuthContext';
import { arrivalGroups, type ArrivalGroup } from '../lib/notificationHistory';
import { NoticeRow, useNoticeHistory } from './MailNotificationPopover';
import {
  clearIslandDeliveryPending,
  discardIslandCandidate,
  hasIslandCandidate,
  hasUsableIslandAction,
  isPageForeground,
  pruneExpiredIslandCandidate,
  reportIslandVisible,
} from '../lib/deliveryTiming';
import { CodeRow } from './CodeRow';
import { MailIslandSurface } from './MailIslandSurface';
import './arrival-island.css';

const ISLAND_VISIBILITY_RETRY_MS = 1000;
const ISLAND_VISIBILITY_MAX_FRAMES = 60;

function isEditableOrDialog(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  if (target.closest('[role="dialog"], [role="alertdialog"], dialog[open]')) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

function isInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element
    && Boolean(target.closest(
      'button, a, input, select, textarea, [role="button"], [role="link"], [contenteditable="true"]'
    ));
}

export function ArrivalIsland({
  arrival,
  reducedMotion,
}: {
  arrival: MailArrival | null;
  reducedMotion: boolean;
}) {
  const { authenticated, sessionGen, hideDetails, openInbox, dismissArrival } = useAuthCore();
  const { codes, more, setPaused } = useRecentCodes();
  const { items, readIds, mark } = useNoticeHistory();
  const panelTitleId = useId();
  const islandRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const headerCloseRef = useRef<HTMLButtonElement>(null);
  const compactCloseRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const swipeRef = useRef<{ pointerId: number; x: number; y: number; startedAt: number } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [groups, setGroups] = useState<ArrivalGroup[]>([]);
  const [copying, setCopying] = useState(false);
  const [openedAtCount, setOpenedAtCount] = useState(0);
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  const [blocked, setBlocked] = useState(false);
  const active = Boolean(arrival);
  const paused = active && !blocked && (hovered || focused || expanded || copying);

  function collapse(restoreFocus: boolean) {
    if (restoreFocus) restoreFocusRef.current = true;
    setFocused(false);
    setExpanded(false);
  }

  function expandPanel() {
    setGroups(arrivalGroups(items, codes));
    setOpenedAtCount(arrival?.count ?? 0);
    setUnfolded(new Set());
    setExpanded(true);
  }

  function closeIsland() {
    setExpanded(false);
    if (arrival) dismissArrival();
  }

  function openArrivalInbox() {
    if (!arrival) return;
    mark(arrival.id, true);
    openInbox(arrival.address, Boolean(arrival.isVaulted), arrival.messageId);
    setExpanded(false);
    dismissArrival();
  }

  function startSwipe(event: ReactPointerEvent<HTMLElement>, fromPanel: boolean) {
    if (event.pointerType === 'mouse' || event.isPrimary === false) return;
    if (isInteractiveTarget(event.target)) return;
    if (fromPanel) {
      const list = listRef.current;
      const target = event.target instanceof Node ? event.target : null;
      if (list && target && list.contains(target) && list.scrollHeight > list.clientHeight + 1) return;
    }
    swipeRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      startedAt: performance.now(),
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture can fail if the pointer already ended.
    }
  }

  function endSwipe(event: ReactPointerEvent<HTMLElement>) {
    const swipe = swipeRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId) return;
    swipeRef.current = null;
    const dx = event.clientX - swipe.x;
    const dy = event.clientY - swipe.y;
    if (dy <= -36 && Math.abs(dx) < Math.abs(dy) * 0.8 && performance.now() - swipe.startedAt < 800) {
      collapse(false);
    }
  }

  function cancelSwipe(event: ReactPointerEvent<HTMLElement>) {
    if (swipeRef.current?.pointerId === event.pointerId) swipeRef.current = null;
  }

  useLayoutEffect(() => {
    if (!active) return;
    const events = new AbortController();
    const { signal } = events;
    const editing = () => document.activeElement?.matches('input, textarea, [contenteditable="true"]');
    let leavingEditor = false;
    let releaseTimer: number | undefined;
    const sync = () => {
      if (signal.aborted) return;
      const dialog = document.querySelector('[role="alertdialog"], [role="dialog"][data-state="open"]:not(.inbox-drawer-r51), .op-notices[data-state="open"]');
      const blocked = Boolean(dialog || editing() || leavingEditor);
      setBlocked(blocked);
      if (blocked) {
        setExpanded(false);
        setHovered(false);
        setFocused(false);
      }
    };
    // A pointer blurs the input before its click is dispatched. Re-inserting the
    // row in that gap would move the filter out from under the finger.
    const release = () => {
      if (!leavingEditor) return;
      window.clearTimeout(releaseTimer);
      releaseTimer = window.setTimeout(() => {
        leavingEditor = false;
        sync();
      }, 0);
    };
    document.addEventListener('pointerdown', event => {
      if (!event.isPrimary || !editing()) return;
      window.clearTimeout(releaseTimer);
      leavingEditor = true;
    }, { signal, capture: true });
    document.addEventListener('pointerup', release, { signal, capture: true });
    document.addEventListener('pointercancel', release, { signal, capture: true });
    window.addEventListener('blur', release, { signal });
    document.addEventListener('focusin', sync, { signal });
    document.addEventListener('focusout', () => queueMicrotask(sync), { signal });
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true });
    sync();
    return () => {
      events.abort();
      window.clearTimeout(releaseTimer);
      observer.disconnect();
    };
  }, [active]);

  useLayoutEffect(() => {
    setPaused(paused);
  }, [paused, setPaused]);

  useEffect(() => () => setPaused(false), [setPaused]);

  useEffect(() => {
    if (active) return;
    restoreFocusRef.current = false;
    setExpanded(false);
    setHovered(false);
    setFocused(false);
    setGroups([]);
  }, [active]);

  useEffect(() => {
    if (expanded) {
      const current = document.activeElement;
      if (!isEditableOrDialog(current)) headerCloseRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const frame = requestAnimationFrame(() => {
      (moreRef.current ?? compactCloseRef.current)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const current = document.activeElement;
      if (
        current instanceof Element
        && current.closest('[role="dialog"], [role="alertdialog"], dialog[open]')
      ) return;
      event.preventDefault();
      collapse(true);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || islandRef.current?.contains(target)) return;
      if (isEditableOrDialog(target)) collapse(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [expanded]);

  const matchedCode = arrival?.codeId
    ? codes.find(code => code.id === arrival.codeId) ?? null
    : null;
  const hasCodeArrival = Boolean(arrival?.codeId);
  const extra = Math.max(0, (arrival?.count ?? 1) - 1);
  const frozenSet = useMemo(() => new Set(groups.flatMap(group => group.ids)), [groups]);
  const newCount = expanded ? Math.max(0, (arrival?.count ?? 0) - openedAtCount,
    codes.filter(code => !frozenSet.has(code.id)).length) : 0;

  useEffect(() => {
    if (!authenticated) {
      discardIslandCandidate(sessionGen);
      return;
    }
    if (expanded || blocked) {
      if (arrival) discardIslandCandidate(sessionGen, arrival.id);
      else discardIslandCandidate(sessionGen);
      return;
    }
    if (!arrival) {
      discardIslandCandidate(sessionGen);
      return;
    }
    if (!isPageForeground()) {
      clearIslandDeliveryPending(sessionGen);
      return;
    }
    const target = arrival;
    const startedAt = performance.now();
    let attempts = 0;
    let frame = 0;
    let cancelled = false;
    function scheduleCheck() {
      frame = requestAnimationFrame(check);
    }
    function check() {
      if (cancelled) return;
      try {
        if (!isPageForeground()) {
          clearIslandDeliveryPending(sessionGen);
          return;
        }
        if (expanded || blocked) {
          discardIslandCandidate(sessionGen, target.id);
          return;
        }
        if (pruneExpiredIslandCandidate(sessionGen, target.id)) return;
        if (!hasIslandCandidate(sessionGen, target.id)) return;
        if (target.codeId) {
          const code = matchedCode;
          if (
            !code || !code.otp || code.id !== target.codeId ||
            !Number.isFinite(code.expiresAt) || Date.now() >= code.expiresAt
          ) {
            discardIslandCandidate(sessionGen, target.id);
            return;
          }
        }
        const root = islandRef.current;
        if (!root || !hasUsableIslandAction(root, Boolean(target.codeId))) {
          attempts += 1;
          if (attempts >= ISLAND_VISIBILITY_MAX_FRAMES || performance.now() - startedAt >= ISLAND_VISIBILITY_RETRY_MS) {
            discardIslandCandidate(sessionGen, target.id);
            return;
          }
          scheduleCheck();
          return;
        }
        reportIslandVisible({
          sessionGen,
          targetId: target.id,
          messageId: target.messageId,
          codeId: target.codeId ?? null,
          usable: true,
        });
      } catch {
        // Timing is best-effort; never affect island rendering.
      }
    }
    scheduleCheck();
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [arrival, codes, matchedCode, expanded, blocked, authenticated, sessionGen, hideDetails]);

  useEffect(() => {
    if (!authenticated) return;
    const onVisibility = () => {
      if (!isPageForeground()) clearIslandDeliveryPending(sessionGen);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [authenticated, sessionGen]);

  const normalTitle = hideDetails ? '新邮件' : arrival?.sender || '新邮件';
  const normalSub = hideDetails ? '内容已隐藏' : arrival?.subject || arrival?.address || '新邮件';
  const openLabel = hideDetails ? '查看新邮件' : `查看 ${normalTitle}`;

  if (!active || blocked) return null;

  return (
    <div className="op-mail-island-slot">
      {expanded && (
        <div
          aria-hidden="true"
          className="arrival-outside"
          onPointerDown={event => event.preventDefault()}
          onClick={event => { event.stopPropagation(); collapse(false); }}
        />
      )}
      <div
        ref={islandRef}
        className="op-mail-island arrival-island"
        role="group"
        aria-label={expanded ? '最近来信' : hideDetails ? '新邮件通知' : '新邮件'}
        data-expanded={expanded ? 'true' : undefined}
        data-reduced-motion={reducedMotion ? 'true' : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') setHovered(true);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') setHovered(false);
        }}
        onFocusCapture={event => setFocused(event.target.matches(':focus-visible'))}
        onBlurCapture={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next)) return;
          setFocused(false);
          if (expanded && next) collapse(false);
        }}
      >
        <div
          className="arrival-bar"
          onPointerDown={expanded ? event => startSwipe(event, false) : undefined}
          onPointerUp={expanded ? endSwipe : undefined}
          onPointerCancel={expanded ? cancelSwipe : undefined}
        >
          <MailIslandSurface reducedMotion={reducedMotion} />
          {expanded ? (
            <>
              <h2 id={panelTitleId} className="arrival-title">
                最近来信
                {more ? <span className="sr-only">，还有更多记录</span> : null}
              </h2>
              <button
                ref={headerCloseRef}
                type="button"
                className="arrival-icon-btn arrival-close-btn"
                aria-label="关闭通知"
                onClick={closeIsland}
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            </>
          ) : arrival ? (
            <>
              {!items.some(item => item.id === arrival.id) ? (
                <div className="arrival-code-missing" aria-disabled="true">此条已不在展示范围</div>
              ) : hasCodeArrival ? (
                matchedCode ? (
                  <div className="arrival-code-slot">
                    <CodeRow key={matchedCode.id} item={matchedCode} compact
                      onCopyActive={setCopying} onOpen={() => mark(matchedCode.id, true)} />
                  </div>
                ) : (
                  <div className="arrival-code-missing" aria-disabled="true">
                    验证码暂不可用
                  </div>
                )
              ) : (
                <button
                  type="button"
                  className="op-arrival-open arrival-normal"
                  title={hideDetails ? '新邮件通知' : normalSub || undefined}
                  aria-label={openLabel}
                  onClick={openArrivalInbox}
                >
                  <span className="op-arrival-seal" aria-hidden="true">
                    <Mail size={12} strokeWidth={2} />
                  </span>
                  <span className="arrival-normal-copy">
                    <span className="arrival-normal-top">
                      <strong className="truncate">{normalTitle}</strong>
                      {!hideDetails && arrival.isVaulted ? (
                        <span className="op-arrival-tag">自用</span>
                      ) : null}
                    </span>
                    <span className="op-arrival-subject truncate">{normalSub}</span>
                  </span>
                </button>
              )}
              <button
                ref={moreRef}
                type="button"
                className="arrival-icon-btn arrival-more-btn"
                aria-expanded={false}
                aria-label={extra ? `展开最近来信，另有 ${formatUnreadCount(extra)} 封新邮件` : '展开最近来信'}
                title="展开最近来信及验证码"
                onClick={expandPanel}
              >
                {extra ? <span aria-hidden="true">{formatUnreadCount(extra, '+')}</span>
                  : <ChevronDown aria-hidden="true" size={16} />}
              </button>
              <button
                ref={compactCloseRef}
                type="button"
                className="arrival-icon-btn arrival-close-btn"
                aria-label="关闭新信提示"
                onClick={closeIsland}
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            </>
          ) : null}
        </div>
          {groups.length > 0 ? (
            <motion.div
              key="arrival-panel"
              className="arrival-panel-wrap"
              initial={reducedMotion ? false : { height: 0, opacity: 0 }}
              inert={!expanded}
              aria-hidden={!expanded}
              animate={expanded ? { height: 'auto', opacity: 1 } : { height: 0, opacity: 0 }}
              onAnimationComplete={() => { if (!expanded) setGroups([]); }}
              transition={{ duration: reducedMotion ? 0 : expanded ? 0.28 : 0.16, ease: [0.2, 0.8, 0.25, 1] }}
            >
              <div
                className="arrival-panel"
                role="region"
                aria-labelledby={panelTitleId}
                onPointerDown={event => startSwipe(event, true)}
                onPointerUp={endSwipe}
                onPointerCancel={cancelSwipe}
              >
                <ul ref={listRef} className="arrival-list" aria-label="最近来信及验证码">
                  <ListHoverPill tag="li" selector=".op-code-row, .op-notice" />
                  {groups.map(({ ids: [first, ...older], notice }) => {
                    if (notice) {
                      const item = items.find(row => row.id === first);
                      return item ? (
                        <NoticeRow key={first} item={item} read={readIds.includes(first)}
                          hideDetails={hideDetails} mark={mark} onOpen={closeIsland} openInbox={openInbox} />
                      ) : <li key={first} className="arrival-row-missing">此条已不在展示范围</li>;
                    }
                    const shown = unfolded.has(first);
                    return (
                      <li className="arrival-row" key={first}>
                        {(shown ? [first, ...older] : [first]).map(id => {
                          const item = codes.find(code => code.id === id);
                          return item ? (
                            <CodeRow key={id} item={item} onOpen={() => { mark(id, true); collapse(false); }} />
                          ) : (
                            <div key={id} className="arrival-row-missing" aria-disabled="true">
                              此条已不在展示范围
                            </div>
                          );
                        })}
                        {older.length > 0 && (
                          <button type="button" className="arrival-earlier" aria-expanded={shown}
                            onClick={() => setUnfolded(prev => {
                              const next = new Set(prev);
                              if (shown) next.delete(first);
                              else next.add(first);
                              return next;
                            })}>
                            {shown ? '收起较早验证码' : `同邮箱较早的 ${formatUnreadCount(older.length)} 条 ›`}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <div className="arrival-new-slot" aria-live="polite">
                  {newCount > 0 ? (
                    <button
                      type="button"
                      className="arrival-update-btn"
                      onClick={() => {
                        expandPanel();
                        if (listRef.current) listRef.current.scrollTop = 0;
                      }}
                    >
                      新增 {formatUnreadCount(newCount)} 条 · 点击更新
                    </button>
                  ) : (
                    <button type="button" className="arrival-collapse" onClick={() => collapse(true)}>
                      最近 {formatUnreadCount(frozenSet.size)} 条 · 收起 ↑
                    </button>
                  )}
                </div>
              </div>
            </motion.div>
          ) : null}
      </div>
    </div>
  );
}
