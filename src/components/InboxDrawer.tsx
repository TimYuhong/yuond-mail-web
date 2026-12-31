import './inbox-drawer-content.css';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { ArrowLeft, MailOpen, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfirmDialog } from './ConfirmDialog';
import { InboxMessageRow } from './InboxMessageRow';
import { ListHoverPill } from './ListHoverPill';
import { InboxReader } from './InboxReader';
import { InboxToolbar } from './InboxToolbar';
import { INBOX_PAGE_SIZE as PAGE_SIZE, useAuthCore, type InboxListPrefetch } from '../context/AuthContext';
import { ApiError, api } from '../lib/api';
import { copyText } from '../lib/format';
import { mailCache, normalizeMailAddress } from '../lib/mailCache';
import { checkDetailTarget, fetchPreviewContent } from '../lib/mailPreview';
import {
  appendMailPage,
  hasServerPreviewSupport,
  matchesMailboxAddress,
  mergePageOneWithLivePushes,
  parseMailboxNewMailEvent,
  upsertMailMessage,
} from '../lib/mailEvents';
import {
  clearPerfQueue,
  enqueuePerfMetric,
  fetchPerformanceClock,
  recordPerf,
} from '../lib/perf';
import {
  createSseClockCalibrator,
  enqueuePendingSseRender,
  getMonotonicUtcNowMs,
  isRenderedButtonUsable,
  MAX_MEASURED_SSE_OTP_IDS,
  parseSseEmitMs,
  type PendingSseRenderEntry,
  type SseClockCalibrator,
} from '../lib/sseTiming';
import type { MailDetail, MailListItem } from '../lib/types';

const IDLE_PREFETCH_COUNT = 3;
const HOVER_PREFETCH_DELAY_MS = 80;
const LIST_RETRY_DELAY_MS = 5000;

type IdleScheduleHandle = { kind: 'idle' | 'timeout'; id: number };

interface ServerSnapshot {
  maxMessageId: number;
  totalCount: number;
}

type BackgroundRefresh = 'poll' | 'refresh' | 'invalidate';
type ListAction = BackgroundRefresh | 'initial' | 'manual' | 'more';

function mergeRefresh(current: BackgroundRefresh | null, next: BackgroundRefresh): BackgroundRefresh {
  if (current === 'invalidate' || next === 'invalidate') return 'invalidate';
  // Polls also reconcile the selected detail after the full list succeeds.
  if (current === 'poll' || next === 'poll') return 'poll';
  return 'refresh';
}

interface PendingListRequest {
  controller: AbortController;
  action: ListAction;
  livePushes: MailListItem[];
  deletedIds: Set<number>;
}

interface PendingListPerf {
  address: string;
  startedAt: number;
}

interface PendingDetailPerf {
  address: string;
  msgId: number;
  name: 'detail_ms' | 'cached_ms';
  startedAt: number;
}

interface DeleteTarget {
  id: number;
  subject: string;
}

type MobileOrigin = { epoch: number } & ({
  direct: true;
} | {
  direct?: false;
  button: HTMLElement;
  viewport: HTMLElement | null;
  scrollTop: number;
});

function scheduleIdleWork(fn: () => void): IdleScheduleHandle {
  if (typeof window.requestIdleCallback === 'function') {
    return {
      kind: 'idle',
      id: window.requestIdleCallback(() => fn(), { timeout: 1500 }),
    };
  }
  return {
    kind: 'timeout',
    id: window.setTimeout(fn, 250),
  };
}

function cancelIdleWork(handle: IdleScheduleHandle | null): void {
  if (!handle) return;
  if (handle.kind === 'idle' && typeof window.cancelIdleCallback === 'function') {
    window.cancelIdleCallback(handle.id);
  } else {
    window.clearTimeout(handle.id);
  }
}

export function InboxDrawer() {
  const {
    authenticated,
    sessionGen,
    sseConnected,
    inboxTarget,
    closeInbox,
    refreshUnread,
    refreshVaultUnread,
    subscribeMail,
    handleSessionRevoked,
  } = useAuthCore();
  const address = inboxTarget?.address || '';
  const initialMessageId = inboxTarget?.initialMessageId;
  const isVaulted = Boolean(inboxTarget?.isVaulted);
  const takeFirstPage = inboxTarget?.takeFirstPage;
  const hasContinuousGlobalSse = inboxTarget?.hasContinuousGlobalSse;

  const [messages, setMessages] = useState<MailListItem[]>([]);
  const [arrivingRow, setArrivingRow] = useState<MailListItem | null>(null);
  const [serverSnapshot, setServerSnapshot] = useState<ServerSnapshot>({
    maxMessageId: 0,
    totalCount: 0,
  });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState('');
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [mailboxSseConnected, setMailboxSseConnected] = useState(false);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [selectedUnread, setSelectedUnread] = useState(false);
  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [html, setHtml] = useState('');
  const [htmlPending, setHtmlPending] = useState(false);
  const [viewMode, setViewMode] = useState<'html' | 'text'>('html');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [legacyOpenFailed, setLegacyOpenFailed] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyAnnounceSeq, setCopyAnnounceSeq] = useState(0);

  const [clearSnapshot, setClearSnapshot] = useState<{
    address: string;
    maxMessageId: number;
    totalCount: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);

  const listRequest = useRef<PendingListRequest | null>(null);
  const pendingRefresh = useRef<BackgroundRefresh | null>(null);
  const pendingMore = useRef(false);
  const cursorRef = useRef<string | null>(null);
  const listRetryTimer = useRef<number | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const verifyDetailRequest = useRef<AbortController | null>(null);
  const prefetchControllerRef = useRef<AbortController | null>(null);
  const prefetchGeneration = useRef(0);
  const idlePrefetchHandleRef = useRef<IdleScheduleHandle | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const compensateTimerRef = useRef<{ id: number; action: BackgroundRefresh } | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);
  const copySeqRef = useRef(0);
  const drawerFocusRef = useRef<HTMLDivElement | null>(null);
  const letterRef = useRef<HTMLDivElement | null>(null);
  const directRowRef = useRef<HTMLDivElement | null>(null);
  const rowTriggerRef = useRef<HTMLElement | null>(null);
  const mobileOriginRef = useRef<MobileOrigin | null>(null);
  const restoreOriginRef = useRef<MobileOrigin | null>(null);
  const entryFocusRef = useRef<HTMLElement | null>(null);

  const authenticatedRef = useRef(authenticated);
  const sessionGenRef = useRef(sessionGen);
  authenticatedRef.current = authenticated;
  sessionGenRef.current = sessionGen;

  const currentAddress = useRef(address);
  const loadedPagesRef = useRef(1);
  const mailboxSseConnectedRef = useRef(false);
  const supportsPreviewRef = useRef(false);
  const handledTargetRef = useRef<typeof inboxTarget>(null);
  const selectedIdRef = useRef<number | null>(null);
  const detailRef = useRef<MailDetail | null>(null);
  const messagesRef = useRef<MailListItem[]>([]);
  const markedReadIdsRef = useRef(new Set<number>());
  const pendingOpenRef = useRef<number | null>(null);
  const loadDetailRef = useRef<(msgId: number, intent?: 'open' | 'preview') => Promise<void>>(async () => {});

  const pendingListPerfRef = useRef<PendingListPerf | null>(null);
  const pendingDetailPerfRef = useRef<PendingDetailPerf | null>(null);
  const addressEpochRef = useRef(0);
  const pendingSseRendersRef = useRef<Map<number, PendingSseRenderEntry>>(new Map());
  const otpButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const measuredSseOtpIdsRef = useRef<Set<number>>(new Set());
  const sseRenderRafRef = useRef<number | null>(null);
  const clockCalibratorRef = useRef<SseClockCalibrator | null>(null);

  const isSessionCurrent = useCallback(
    (expectedSessionGen: number): boolean =>
      authenticatedRef.current && sessionGenRef.current === expectedSessionGen,
    []
  );

  const resetCopyFeedback = useCallback(() => {
    copySeqRef.current += 1;
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    setCopiedKey(null);
  }, []);

  useEffect(() => {
    return () => {
      copySeqRef.current += 1;
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    resetCopyFeedback();
  }, [authenticated, inboxTarget, sessionGen, resetCopyFeedback]);

  const handleCopyWithCheck = useCallback(async (key: string, text: string) => {
    if (!text) {
      toast.error('没有可复制的内容');
      return;
    }
    const seq = ++copySeqRef.current;
    const ok = await copyText(text);
    if (seq !== copySeqRef.current) return;
    if (!ok) {
      setCopiedKey((current) => (current === key ? null : current));
      toast.error('复制失败，请手动复制');
      return;
    }
    setCopiedKey(key);
    setCopyAnnounceSeq((count) => count + 1);
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = window.setTimeout(() => {
      copyResetTimerRef.current = null;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1400);
  }, []);

  const cancelPendingPrefetch = useCallback(() => {
    ++prefetchGeneration.current;
    cancelIdleWork(idlePrefetchHandleRef.current);
    idlePrefetchHandleRef.current = null;
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    prefetchControllerRef.current?.abort();
    prefetchControllerRef.current = null;
  }, []);

  const clearCompensateTimer = useCallback(() => {
    if (compensateTimerRef.current !== null) {
      window.clearTimeout(compensateTimerRef.current.id);
      compensateTimerRef.current = null;
    }
  }, []);

  const cancelSseRenderRaf = useCallback(() => {
    if (sseRenderRafRef.current !== null) {
      window.cancelAnimationFrame(sseRenderRafRef.current);
      sseRenderRafRef.current = null;
    }
  }, []);

  const resetSseTimingState = useCallback(() => {
    addressEpochRef.current += 1;
    pendingSseRendersRef.current.clear();
    otpButtonRefs.current.clear();
    measuredSseOtpIdsRef.current.clear();
    cancelSseRenderRaf();
    clockCalibratorRef.current?.invalidate();
  }, [cancelSseRenderRaf]);

  const scheduleSseRenderFlush = useCallback(() => {
    if (sseRenderRafRef.current !== null) return;
    if (!authenticatedRef.current || pendingSseRendersRef.current.size === 0) return;
    if (typeof document !== 'undefined' && document.hidden) {
      pendingSseRendersRef.current.clear();
      return;
    }
    const scheduledSessionGen = sessionGenRef.current;
    const scheduledAddress = currentAddress.current;
    const scheduledEpoch = addressEpochRef.current;
    const rafId = window.requestAnimationFrame(() => {
      if (sseRenderRafRef.current === rafId) {
        sseRenderRafRef.current = null;
      }
      if (typeof document !== 'undefined' && document.hidden) {
        pendingSseRendersRef.current.clear();
        return;
      }
      if (
        !isSessionCurrent(scheduledSessionGen) ||
        currentAddress.current !== scheduledAddress ||
        addressEpochRef.current !== scheduledEpoch
      ) {
        return;
      }
      const nowPerf = performance.now();
      for (const [msgId, entry] of Array.from(pendingSseRendersRef.current.entries())) {
        if (
          entry.sessionGen !== scheduledSessionGen ||
          entry.address !== scheduledAddress ||
          entry.addressEpoch !== scheduledEpoch
        ) {
          pendingSseRendersRef.current.delete(msgId);
          continue;
        }
        const btn = otpButtonRefs.current.get(msgId) ?? null;
        if (!btn) {
          // Real button has not mounted yet (commit still queued). Keep pending.
          continue;
        }
        if (!btn.isConnected) {
          // Detached old DOM reference; drop dead ref without losing a pending remount.
          otpButtonRefs.current.delete(msgId);
          continue;
        }
        pendingSseRendersRef.current.delete(msgId);
        if (measuredSseOtpIdsRef.current.has(msgId)) {
          continue;
        }
        if (!isRenderedButtonUsable(btn)) {
          continue;
        }
        const renderMs = nowPerf - entry.receivedPerfMs;
        if (Number.isFinite(renderMs) && renderMs >= 0) {
          while (measuredSseOtpIdsRef.current.size >= MAX_MEASURED_SSE_OTP_IDS) {
            const oldest = measuredSseOtpIdsRef.current.values().next();
            if (oldest.done) break;
            measuredSseOtpIdsRef.current.delete(oldest.value);
          }
          measuredSseOtpIdsRef.current.add(msgId);
          enqueuePerfMetric('sse_render_ms', renderMs);
        }
      }
    });
    sseRenderRafRef.current = rafId;
  }, [isSessionCurrent]);

  const handleOtpButtonRef = useCallback(
    (msgId: number, el: HTMLButtonElement | null) => {
      if (el) {
        otpButtonRefs.current.set(msgId, el);
        if (pendingSseRendersRef.current.has(msgId)) {
          scheduleSseRenderFlush();
        }
      } else {
        otpButtonRefs.current.delete(msgId);
      }
    },
    [scheduleSseRenderFlush]
  );

  const handleBackToList = useCallback(() => {
    mobileOriginRef.current = null;
    entryFocusRef.current = null;
    pendingOpenRef.current = null;
    setMobileOpen(false);
    detailRequest.current?.abort();
    detailRequest.current = null;
    verifyDetailRequest.current?.abort();
    verifyDetailRequest.current = null;
    pendingDetailPerfRef.current = null;
    selectedIdRef.current = null;
    detailRef.current = null;
    setSelectedId(null);
    setDetail(null);
    setHtml('');
    setHtmlPending(false);
    setDetailError('');
    setLoadingDetail(false);
  }, []);

  const handleReaderBack = useCallback(() => {
    restoreOriginRef.current = mobileOriginRef.current;
    handleBackToList();
  }, [handleBackToList]);

  const reducedMotion = usePrefersReducedMotion();
  const previousMobileOpen = useRef(mobileOpen);
  useLayoutEffect(() => {
    if (previousMobileOpen.current === mobileOpen) return;
    previousMobileOpen.current = mobileOpen;
    if (reducedMotion || !window.matchMedia?.('(max-width: 767px)').matches) return;
    const pane = drawerFocusRef.current?.querySelector<HTMLElement>(
      mobileOpen ? '.inbox-drawer-letter' : '.inbox-drawer-rail',
    );
    const motion = pane?.animate?.(
      [{ transform: `translateX(${mobileOpen ? 14 : -14}px)`, opacity: 0.8 },
       { transform: 'translateX(0)', opacity: 1 }],
      { duration: 160, easing: 'ease-out' },
    );
    return () => motion?.cancel();
  }, [mobileOpen, reducedMotion]);

  useLayoutEffect(() => {
    const origin = mobileOpen ? mobileOriginRef.current : restoreOriginRef.current;
    if (!mobileOpen) restoreOriginRef.current = null;
    if (!origin || !authenticated || !address || origin.epoch !== addressEpochRef.current ||
        window.matchMedia('(min-width: 768px)').matches) return;

    if (!mobileOpen) {
      if (origin.direct) {
        // The first list and detail can commit together, with the rail already hidden.
        // Resolve the live button only after returning, as SSE may have moved the row.
        const button = directRowRef.current?.querySelector<HTMLElement>('button, [role="button"]');
        if (selectedId !== null || !button?.getClientRects().length ||
            button.matches(':disabled, [aria-disabled="true"]')) return;
        button.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        button.focus({ preventScroll: true });
        return;
      }
      const { button, viewport, scrollTop } = origin;
      if (selectedId !== null || !drawerFocusRef.current?.contains(button) ||
          !button.getClientRects().length || button.matches(':disabled, [aria-disabled="true"]')) return;
      if (viewport) {
        viewport.scrollTop = scrollTop;
        const bounds = viewport.getBoundingClientRect();
        const row = button.getBoundingClientRect();
        if (row.bottom <= bounds.top || row.top >= bounds.bottom) return;
      }
      button.focus({ preventScroll: true });
      return;
    }

    // The loading, error and success views each mount their own back button.
    const previous = entryFocusRef.current;
    const active = document.activeElement;
    if (previous?.isConnected || (active && active !== document.body && (origin.direct || active !== origin.button) &&
        active !== drawerFocusRef.current && !active.matches('[role="dialog"]'))) return;
    const letter = letterRef.current;
    if (!letter?.getClientRects().length) return;
    const target = letter.querySelector<HTMLElement>(
      'button.inbox-drawer-back, button[aria-label="返回列表"], button[aria-label="返回"]'
    ) ?? letter.querySelector<HTMLElement>('h2, h3, [role="heading"]') ?? letter;
    if (!target.matches('button, [tabindex]')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    entryFocusRef.current = target;
  }, [authenticated, address, mobileOpen, selectedId, loadingDetail, detailError, detail]);

  const invalidateAddressDetailState = useCallback(
    (targetAddress: string) => {
      cancelPendingPrefetch();
      // A partially loaded detail may already have text but still be waiting for HTML.
      // A legacy request can only be started by a click. Never replay it during reconciliation.
      if (supportsPreviewRef.current) {
        if (detailRequest.current || verifyDetailRequest.current) detailRef.current = null;
        detailRequest.current?.abort();
        detailRequest.current = null;
        pendingOpenRef.current = null;
      }
      verifyDetailRequest.current?.abort();
      verifyDetailRequest.current = null;
      pendingDetailPerfRef.current = null;
      mailCache.invalidateAddress(targetAddress);
      markedReadIdsRef.current.clear();
      if (authenticatedRef.current && targetAddress === currentAddress.current) {
        prefetchControllerRef.current = new AbortController();
      }
    },
    [cancelPendingPrefetch]
  );

  const prefetchMessage = useCallback(
    async (targetAddress: string, msgId: number) => {
      const expectedSessionGen = sessionGenRef.current;
      if (
        !isSessionCurrent(expectedSessionGen) ||
        !targetAddress ||
        targetAddress !== currentAddress.current ||
        !supportsPreviewRef.current ||
        !messagesRef.current.some((item) => item.id === msgId) ||
        document.hidden
      ) {
        return;
      }
      if (mailCache.has(targetAddress, msgId) || mailCache.isInFlight(targetAddress, msgId)) {
        return;
      }
      if (!prefetchControllerRef.current || prefetchControllerRef.current.signal.aborted) {
        prefetchControllerRef.current = new AbortController();
      }
      const { signal } = prefetchControllerRef.current;
      try {
        await mailCache.load(
          targetAddress,
          msgId,
          (sharedSignal) => fetchPreviewContent(targetAddress, msgId, sharedSignal),
          { signal, cacheable: true }
        );
      } catch {
        // Ignore aborted or failed background prefetch requests.
      }
    },
    [isSessionCurrent]
  );

  const scheduleIdlePrefetch = useCallback(
    (targetAddress: string, items: MailListItem[]) => {
      // An earlier idle callback may already be awaiting its first message.
      const generation = ++prefetchGeneration.current;
      cancelIdleWork(idlePrefetchHandleRef.current);
      idlePrefetchHandleRef.current = null;
      const expectedSessionGen = sessionGenRef.current;
      if (
        !isSessionCurrent(expectedSessionGen) ||
        !targetAddress ||
        targetAddress !== currentAddress.current ||
        !supportsPreviewRef.current ||
        document.hidden
      ) {
        return;
      }
      const candidateIds = items
        .slice(0, IDLE_PREFETCH_COUNT)
        .map((item) => item.id)
        .filter((id) => !mailCache.has(targetAddress, id) && !mailCache.isInFlight(targetAddress, id));
      if (candidateIds.length === 0) return;

      idlePrefetchHandleRef.current = scheduleIdleWork(() => {
        idlePrefetchHandleRef.current = null;
        void (async () => {
          for (const id of candidateIds) {
            if (
              generation !== prefetchGeneration.current ||
              !isSessionCurrent(expectedSessionGen) ||
              targetAddress !== currentAddress.current ||
              !supportsPreviewRef.current ||
              document.hidden
            ) {
              break;
            }
            await prefetchMessage(targetAddress, id);
          }
        })();
      });
    },
    [isSessionCurrent, prefetchMessage]
  );

  const handleHoverStart = useCallback(
    (msgId: number) => {
      if (!authenticatedRef.current || !address || !supportsPreviewRef.current) return;
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      if (mailCache.has(address, msgId) || mailCache.isInFlight(address, msgId)) return;
      const targetAddress = address;
      const expectedSessionGen = sessionGenRef.current;
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        if (isSessionCurrent(expectedSessionGen)) {
          void prefetchMessage(targetAddress, msgId);
        }
      }, HOVER_PREFETCH_DELAY_MS);
    },
    [address, isSessionCurrent, prefetchMessage]
  );

  const handleHoverEnd = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const markOpenedRead = useCallback(
    (msgId: number, targetAddress: string) => {
      const expectedSessionGen = sessionGenRef.current;
      if (!isSessionCurrent(expectedSessionGen)) return;
      const epoch = addressEpochRef.current;
      const currentItem = messagesRef.current.find((m) => m.id === msgId);
      if (currentItem?.unread === false || markedReadIdsRef.current.has(msgId)) return;
      markedReadIdsRef.current.add(msgId);
      void api
        .markMessageRead(msgId, targetAddress)
        .then(() => {
          if (!isSessionCurrent(expectedSessionGen)) return;
          if (epoch === addressEpochRef.current && targetAddress === currentAddress.current) {
            if (selectedIdRef.current === msgId) setSelectedUnread(false);
            messagesRef.current = messagesRef.current.map((m) =>
              m.id === msgId ? { ...m, unread: false } : m
            );
            setMessages(messagesRef.current);
          }
          if (isVaulted) refreshVaultUnread();
          else refreshUnread();
        })
        .catch(() => {
          if (!isSessionCurrent(expectedSessionGen)) return;
          if (epoch !== addressEpochRef.current || targetAddress !== currentAddress.current) return;
          markedReadIdsRef.current.delete(msgId);
          if (messagesRef.current.find((m) => m.id === msgId)?.unread !== false) {
            toast.error('标记已读失败，请重试');
          }
        });
    },
    [isSessionCurrent, isVaulted, refreshUnread, refreshVaultUnread]
  );

  const verifySelectedMessage = useCallback(
    async (targetAddress: string, msgId: number, expectedSessionGen: number) => {
      verifyDetailRequest.current?.abort();
      const controller = new AbortController();
      verifyDetailRequest.current = controller;
      try {
        const { content } = await mailCache.load(
          targetAddress,
          msgId,
          (sharedSignal) => fetchPreviewContent(targetAddress, msgId, sharedSignal),
          { signal: controller.signal, cacheable: true }
        );
        if (
          controller.signal.aborted ||
          !isSessionCurrent(expectedSessionGen) ||
          targetAddress !== currentAddress.current ||
          selectedIdRef.current !== msgId
        ) {
          return;
        }
        if (detailRef.current?.id !== msgId) {
          const d = content.detail;
          detailRef.current = d;
          setDetail(d);
          setLoadingDetail(false);
          setDetailError('');
          setHtml(content.html);
          setViewMode(d.has_html && content.html ? 'html' : 'text');
          setHtmlPending(false);
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          !isSessionCurrent(expectedSessionGen) ||
          targetAddress !== currentAddress.current ||
          selectedIdRef.current !== msgId
        ) {
          return;
        }
        if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
          handleBackToList();
          return;
        }
        if (detailRef.current?.id !== msgId) {
          setLoadingDetail(false);
          setHtmlPending(false);
          setLegacyOpenFailed(false);
          setDetailError(err instanceof Error ? err.message : '读取邮件失败');
        }
      } finally {
        if (verifyDetailRequest.current === controller) {
          verifyDetailRequest.current = null;
        }
      }
    },
    [handleBackToList, isSessionCurrent]
  );

  const cancelListRequests = useCallback(() => {
    if (listRetryTimer.current !== null) {
      window.clearTimeout(listRetryTimer.current);
      listRetryTimer.current = null;
    }
    listRequest.current?.controller.abort();
    listRequest.current = null;
    pendingRefresh.current = null;
    pendingMore.current = false;
  }, []);

  const loadMessages = useCallback(
    async function run(action: ListAction, prefetched?: InboxListPrefetch): Promise<void> {
      const expectedSessionGen = sessionGenRef.current;
      if (!isSessionCurrent(expectedSessionGen) || !address || address !== currentAddress.current) {
        return;
      }

      // Only one writer owns the page chain. A queued click uses the newly committed cursor.
      const foreground = action === 'initial' || action === 'manual';
      const active = listRequest.current;
      if (foreground) {
        cancelListRequests();
        clearCompensateTimer();
        setLoadingMore(false);
        setLoadingList(true);
        pendingListPerfRef.current ??= {
          address,
          startedAt: prefetched?.startedAt ?? performance.now(),
        };
      } else if (action === 'more' && active) {
        if (active.action !== 'more') {
          pendingMore.current = true;
          setLoadingMore(true);
        }
        return;
      } else if (action !== 'more' && (active || listRetryTimer.current !== null)) {
        // Coalesce pending events even during the retry delay.
        pendingRefresh.current = mergeRefresh(pendingRefresh.current, action);
        return;
      }

      const moreCursor = action === 'more' ? cursorRef.current : null;
      if (action === 'more' && !moreCursor) return;
      if (moreCursor) setLoadingMore(true);
      const targetPages = foreground ? 1 : loadedPagesRef.current;
      const explicitInvalidation = action === 'manual' || action === 'invalidate';
      if (explicitInvalidation) invalidateAddressDetailState(address);
      const controller = prefetched?.controller ?? new AbortController();
      const reqState: PendingListRequest = {
        controller,
        action,
        livePushes: [],
        deletedIds: new Set<number>(),
      };
      listRequest.current = reqState;
      const isCurrent = () =>
        !controller.signal.aborted &&
        listRequest.current === reqState &&
        isSessionCurrent(expectedSessionGen) &&
        address === currentAddress.current;

      try {
        const res = prefetched
          ? await prefetched.response
          : await api.listMessages(address, {
              limit: PAGE_SIZE,
              cursor: moreCursor,
              signal: controller.signal,
            });
        if (!isCurrent()) return;

        if (initialMessageId !== undefined && (
          !('address' in res) || typeof res.address !== 'string' ||
          !/^[^\s@]+@[^\s@]+$/.test(res.address.trim()) ||
          normalizeMailAddress(res.address) !== normalizeMailAddress(address)
        )) {
          throw new Error('邮件列表与目标邮箱不匹配，请重试');
        }
        const page = Array.isArray(res.messages) ? res.messages : [];
        let cursor =
          typeof res.next_cursor === 'string' && res.next_cursor && res.next_cursor !== moreCursor
            ? res.next_cursor
            : null;

        if (moreCursor) {
          const items = page.filter((item) => !reqState.deletedIds.has(item.id));
          loadedPagesRef.current += 1;
          messagesRef.current = appendMailPage(messagesRef.current, items);
          setMessages(messagesRef.current);
          cursorRef.current = cursor;
          setNextCursor(cursor);
          return;
        }

        const canPreview = hasServerPreviewSupport(res);
        const authoritativeTotal = Math.max(0, Number(res.total_count ?? page.length));
        const authoritativeMaxId = Math.max(0, Number(res.max_message_id || 0));

        // Publish only a complete chain. A failed tail must not replace the old rows or cursor.
        let accumulated = page;
        let fetchedPages = 1;
        while (fetchedPages < targetPages && cursor) {
          const nextRes = await api.listMessages(address, {
            limit: PAGE_SIZE,
            cursor,
            signal: controller.signal,
          });
          if (!isCurrent()) return;
          const pageItems = Array.isArray(nextRes.messages) ? nextRes.messages : [];
          accumulated = appendMailPage(accumulated, pageItems);
          fetchedPages += 1;
          cursor =
            typeof nextRes.next_cursor === 'string' &&
            nextRes.next_cursor.length > 0 &&
            nextRes.next_cursor !== cursor
              ? nextRes.next_cursor
              : null;
        }

        if (action === 'poll' && !detailRequest.current && !verifyDetailRequest.current) {
          invalidateAddressDetailState(address);
        } else if (!explicitInvalidation && authoritativeTotal === 0) {
          mailCache.invalidateAddress(address);
        }
        const lostPreview = supportsPreviewRef.current && !canPreview;
        supportsPreviewRef.current = canPreview;
        loadedPagesRef.current = fetchedPages;

        const { items } = mergePageOneWithLivePushes(
          accumulated,
          authoritativeMaxId,
          reqState.livePushes,
          reqState.deletedIds
        );
        let deletedInSnapshot = 0;
        for (const deletedId of reqState.deletedIds) {
          if (deletedId <= authoritativeMaxId) deletedInSnapshot += 1;
        }
        const adjustedServerTotal = Math.max(0, authoritativeTotal - deletedInSnapshot);

        // Recheck every loaded page, but avoid re-prefetching the same previews on each tick.
        const shouldPrefetch = action !== 'poll' || items[0]?.id !== messagesRef.current[0]?.id;
        messagesRef.current = items;
        if (authoritativeTotal === 0 && items.length === 0) {
          pendingSseRendersRef.current.clear();
          measuredSseOtpIdsRef.current.clear();
        } else {
          const presentIds = new Set<number>();
          const presentOtpIds = new Set<number>();
          for (const item of items) {
            presentIds.add(item.id);
            if (item.otp) presentOtpIds.add(item.id);
          }
          for (const id of Array.from(pendingSseRendersRef.current.keys())) {
            if (id <= authoritativeMaxId && !presentOtpIds.has(id)) {
              pendingSseRendersRef.current.delete(id);
            }
          }
          for (const id of Array.from(measuredSseOtpIdsRef.current.values())) {
            if (id <= authoritativeMaxId && !presentIds.has(id)) {
              measuredSseOtpIdsRef.current.delete(id);
            }
          }
        }
        setMessages(items);
        setServerSnapshot({
          maxMessageId: authoritativeMaxId,
          totalCount: adjustedServerTotal,
        });
        cursorRef.current = cursor;
        setNextCursor(cursor);
        setListLoaded(true);
        setListError('');

        const activeSelectedId = selectedIdRef.current;
        // Consume the intent only after a current first page establishes preview support.
        // A newer selection (including one made during a list retry) always wins.
        if (initialMessageId !== undefined && activeSelectedId === null &&
            handledTargetRef.current !== inboxTarget) {
          handledTargetRef.current = inboxTarget;
          const present = items.some((item) => item.id === initialMessageId);
          const mayBeOnLaterPage = canPreview && cursor !== null && !reqState.deletedIds.has(initialMessageId);
          if (!Number.isSafeInteger(initialMessageId) || initialMessageId <= 0 ||
              (!present && !mayBeOnLaterPage)) {
            toast.error('找不到指定邮件，可能已被删除');
          } else {
            // A cached detail alone cannot confirm membership beyond the loaded pages.
            const cached = mailCache.get(address, initialMessageId);
            if (cached && (!present || cached.detail.id !== initialMessageId ||
                normalizeMailAddress(cached.detail.address) !== normalizeMailAddress(address))) {
              mailCache.invalidateMessage(address, initialMessageId);
            }
            if (typeof window.matchMedia === 'function' && !window.matchMedia('(min-width: 768px)').matches) {
              mobileOriginRef.current = { direct: true, epoch: addressEpochRef.current };
              entryFocusRef.current = null;
            }
            void loadDetailRef.current(initialMessageId, 'open');
          }
        } else if (
          activeSelectedId !== null &&
          (explicitInvalidation || action === 'poll' || !canPreview || cursor === null)
        ) {
          if (items.length === 0 || (lostPreview && !detailRef.current)) {
            handleBackToList();
          } else if (items.some((item) => item.id === activeSelectedId)) {
            if (canPreview && detailRef.current?.id !== activeSelectedId && !detailRequest.current) {
              void loadDetailRef.current(activeSelectedId);
            }
          } else if (!canPreview || cursor === null) {
            handleBackToList();
          } else if (!detailRequest.current && !verifyDetailRequest.current) {
            void verifySelectedMessage(address, activeSelectedId, expectedSessionGen);
          }
        }

        if (shouldPrefetch && canPreview && items.length > 0) {
          scheduleIdlePrefetch(address, items);
        }
      } catch (err) {
        if (!isCurrent()) return;
        // A failed recalibration keeps the old list. Resume any detail it interrupted.
        const selected = selectedIdRef.current;
        if (
          explicitInvalidation &&
          selected !== null &&
          !detailRef.current &&
          !detailRequest.current
        ) {
          void loadDetailRef.current(selected);
        }
        if (moreCursor) {
          toast.error(err instanceof Error ? err.message : '加载更多邮件失败');
        } else if (foreground) {
          pendingListPerfRef.current = null;
          const msg = err instanceof Error ? err.message : '加载邮件失败';
          setListLoaded(false);
          setListError(msg);
          toast.error(msg);
        } else if (action !== 'more') {
          // A connected mailbox may never emit another change. Retry even without a poll.
          // An invalidation already cleared the cache. Don't repeatedly abort a slow detail.
          const retryAction = action === 'invalidate' ? 'poll' : action;
          pendingRefresh.current = mergeRefresh(pendingRefresh.current, retryAction);
          listRetryTimer.current = window.setTimeout(() => {
            listRetryTimer.current = null;
            if (!isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) return;
            const retry = pendingRefresh.current;
            pendingRefresh.current = null;
            if (retry) void run(retry);
          }, LIST_RETRY_DELAY_MS);
        }
      } finally {
        if (isCurrent()) {
          listRequest.current = null;
          if (foreground) setLoadingList(false);
          const more = pendingMore.current && cursorRef.current !== null;
          pendingMore.current = false;
          if (more) {
            void run('more');
          } else {
            setLoadingMore(false);
            if (listRetryTimer.current === null) {
              const refresh = pendingRefresh.current;
              pendingRefresh.current = null;
              if (refresh) void run(refresh);
            }
          }
        }
      }
    },
    [
      address,
      inboxTarget,
      initialMessageId,
      cancelListRequests,
      clearCompensateTimer,
      handleBackToList,
      invalidateAddressDetailState,
      isSessionCurrent,
      scheduleIdlePrefetch,
      verifySelectedMessage,
    ]
  );

  const loadDetail = useCallback(
    async (msgId: number, intent: 'open' | 'preview' = 'preview') => {
      const expectedSessionGen = sessionGenRef.current;
      if (!isSessionCurrent(expectedSessionGen) || !address || address !== currentAddress.current) return;
      const canPreview = supportsPreviewRef.current;
      if (intent === 'preview' && !canPreview) return;
      if (intent === 'open') {
        setMobileOpen(true);
        if (selectedIdRef.current === msgId) {
          if (detailRef.current?.id === msgId) {
            if (canPreview) markOpenedRead(msgId, address);
            return;
          }
          if (detailRequest.current) {
            if (canPreview) pendingOpenRef.current = msgId;
            return;
          }
        }
      }
      // Only an explicit open may authorize a read on this particular request.
      pendingOpenRef.current = intent === 'open' && canPreview ? msgId : null;
      const finishOpen = () => {
        if (pendingOpenRef.current !== msgId) return;
        pendingOpenRef.current = null;
        markOpenedRead(msgId, address);
      };
      const startedAt = performance.now();
      detailRequest.current?.abort();
      verifyDetailRequest.current?.abort();
      verifyDetailRequest.current = null;
      const request = new AbortController();
      detailRequest.current = request;
      const { signal } = request;
      setSelectedId(msgId);
      selectedIdRef.current = msgId;

      const row = messagesRef.current.find((m) => m.id === msgId);
      if (row) setSelectedUnread(row.unread);
      const cached = canPreview || !row?.unread
        ? mailCache.get(address, msgId)
        : null;
      if (cached && cached.htmlResolved) {
        detailRequest.current = null;
        pendingDetailPerfRef.current = {
          address,
          msgId,
          name: 'cached_ms',
          startedAt,
        };
        detailRef.current = cached.detail;
        setDetail(cached.detail);
        setHtml(cached.html);
        setViewMode(cached.detail.has_html && Boolean(cached.html) ? 'html' : 'text');
        setDetailError('');
        setLoadingDetail(false);
        setHtmlPending(false);
        finishOpen();
        return;
      }

      pendingDetailPerfRef.current = {
        address,
        msgId,
        name: 'detail_ms',
        startedAt,
      };
      detailRef.current = null;
      setDetail(null);
      setHtml('');
      setDetailError('');
      setLoadingDetail(true);
      setHtmlPending(!canPreview);

      try {
        if (canPreview) {
          const { content } = await mailCache.load(
            address,
            msgId,
            (sharedSignal) => fetchPreviewContent(address, msgId, sharedSignal),
            { signal, cacheable: true }
          );
          if (
            signal.aborted ||
            !isSessionCurrent(expectedSessionGen) ||
            address !== currentAddress.current
          ) {
            return;
          }

          const d = content.detail;
          detailRef.current = d;
          setDetail(d);
          setLoadingDetail(false);
          finishOpen();

          setHtml(content.html);
          setViewMode(d.has_html && content.html ? 'html' : 'text');
          setHtmlPending(false);
          return;
        }

        // Legacy server path: keep parallel detail + HTML requests without preview=1 or /read.
        const cacheEpoch = mailCache.getSessionEpoch();
        const info = api.getMessageDetail(msgId, address, { signal });
        const preview = api.getMessageHtml(msgId, address, signal).catch(() => '');
        const d = await info;
        if (
          signal.aborted ||
          !isSessionCurrent(expectedSessionGen) ||
          address !== currentAddress.current
        ) {
          return;
        }
        checkDetailTarget(d, address, msgId);
        detailRef.current = d;
        setDetail(d);
        setLoadingDetail(false);
        setSelectedUnread(false);
        setViewMode(d.has_html ? 'html' : 'text');
        messagesRef.current = messagesRef.current.map((m) =>
          m.id === msgId ? { ...m, unread: false } : m
        );
        setMessages(messagesRef.current);
        if (isVaulted) refreshVaultUnread();
        else refreshUnread();

        const fetchedHtml = await preview;
        if (
          signal.aborted ||
          !isSessionCurrent(expectedSessionGen) ||
          address !== currentAddress.current
        ) {
          return;
        }
        const resolvedHtml = fetchedHtml || (typeof d.html === 'string' ? d.html : '');
        setHtml(resolvedHtml);
        setHtmlPending(false);
        if (!d.has_html || Boolean(resolvedHtml)) {
          mailCache.set(
            address,
            msgId,
            { detail: d, html: resolvedHtml, htmlResolved: true },
            cacheEpoch
          );
        }
        if (!resolvedHtml) {
          setViewMode('text');
          if (d.has_html) toast.error('网页预览加载失败，已切换到纯文本');
        }
      } catch (err) {
        if (!signal.aborted && isSessionCurrent(expectedSessionGen)) {
          pendingDetailPerfRef.current = null;
          if (msgId === initialMessageId && err instanceof ApiError &&
              (err.status === 404 || err.status === 410)) {
            handleBackToList();
            toast.error('找不到指定邮件，可能已被删除');
            return;
          }
          const msg = err instanceof Error ? err.message : '读取邮件失败';
          setLegacyOpenFailed(intent === 'open' && !canPreview);
          setDetailError(msg);
          toast.error(msg);
          setLoadingDetail(false);
          setHtmlPending(false);
          request.abort();
        }
      } finally {
        if (detailRequest.current === request) {
          pendingOpenRef.current = null;
          detailRequest.current = null;
          if (!signal.aborted && isSessionCurrent(expectedSessionGen)) setHtmlPending(false);
        }
      }
    },
    [address, handleBackToList, initialMessageId, isSessionCurrent, isVaulted, markOpenedRead, refreshUnread, refreshVaultUnread]
  );

  loadDetailRef.current = loadDetail;
  const captureRowTrigger = useCallback((event: SyntheticEvent<HTMLDivElement>) => {
    rowTriggerRef.current = event.target instanceof Element
      ? event.target.closest<HTMLElement>('button, [role="button"]')
      : null;
  }, []);

  const handleSelectMessage = useCallback((id: number) => {
    // SSE can publish rows before the direct entry's list response has been validated.
    if (initialMessageId !== undefined && !listLoaded && handledTargetRef.current !== inboxTarget) return;
    handledTargetRef.current = inboxTarget;
    const button = rowTriggerRef.current;
    rowTriggerRef.current = null;
    if (button && button.getClientRects().length && typeof window.matchMedia === 'function' &&
        !window.matchMedia('(min-width: 768px)').matches) {
      const viewport = button.closest<HTMLElement>('[data-radix-scroll-area-viewport]');
      mobileOriginRef.current = {
        button,
        viewport,
        scrollTop: viewport?.scrollTop ?? 0,
        epoch: addressEpochRef.current,
      };
      entryFocusRef.current = null;
    }
    void loadDetailRef.current(id, 'open');
  }, [inboxTarget, initialMessageId, listLoaded]);

  const scheduleCompensateRefresh = useCallback(
    (targetAddress: string, action: BackgroundRefresh) => {
      const pending = compensateTimerRef.current;
      if (pending) {
        pending.action = mergeRefresh(pending.action, action);
        return;
      }
      const expectedSessionGen = sessionGenRef.current;
      const id = window.setTimeout(() => {
        const scheduled = compensateTimerRef.current;
        compensateTimerRef.current = null;
        if (
          !scheduled ||
          !isSessionCurrent(expectedSessionGen) ||
          targetAddress !== currentAddress.current
        ) {
          return;
        }
        void loadMessages(scheduled.action);
      }, 120);
      compensateTimerRef.current = { id, action };
    },
    [isSessionCurrent, loadMessages]
  );

  useEffect(() => {
    clearPerfQueue();
    if (!authenticated) {
      resetSseTimingState();
    }
  }, [authenticated, sessionGen, resetSseTimingState]);

  // Immediately abort all pending operations and drop local state on logout / session reset.
  useEffect(() => {
    if (authenticated) return;
    currentAddress.current = '';
    cursorRef.current = null;
    loadedPagesRef.current = 1;
    mailboxSseConnectedRef.current = false;
    supportsPreviewRef.current = false;
    selectedIdRef.current = null;
    detailRef.current = null;
    messagesRef.current = [];
    markedReadIdsRef.current.clear();
    pendingListPerfRef.current = null;
    pendingDetailPerfRef.current = null;
    resetSseTimingState();
    cancelPendingPrefetch();
    clearCompensateTimer();
    cancelListRequests();
    detailRequest.current?.abort();
    detailRequest.current = null;
    verifyDetailRequest.current?.abort();
    verifyDetailRequest.current = null;

    setMessages([]);
    setServerSnapshot({ maxMessageId: 0, totalCount: 0 });
    setNextCursor(null);
    setListLoaded(false);
    setListError('');
    setSelectedId(null);
    setDetail(null);
    setHtml('');
    setHtmlPending(false);
    setDetailError('');
    setClearSnapshot(null);
    setDeleteTarget(null);
    setLoadingList(false);
    setLoadingMore(false);
    setLoadingDetail(false);
    setMailboxSseConnected(false);
  }, [authenticated, sessionGen, cancelListRequests, cancelPendingPrefetch, clearCompensateTimer, resetSseTimingState]);

  // Reset state and load page 1 whenever address changes.
  useLayoutEffect(() => {
    if (!authenticated || !address) handledTargetRef.current = null;
    mobileOriginRef.current = null;
    restoreOriginRef.current = null;
    rowTriggerRef.current = null;
    entryFocusRef.current = null;
    pendingOpenRef.current = null;
    setMobileOpen(false);
    setArrivingRow(null);
    currentAddress.current = address;
    cursorRef.current = null;
    loadedPagesRef.current = 1;
    mailboxSseConnectedRef.current = false;
    supportsPreviewRef.current = false;
    selectedIdRef.current = null;
    detailRef.current = null;
    messagesRef.current = [];
    markedReadIdsRef.current.clear();
    pendingListPerfRef.current = null;
    pendingDetailPerfRef.current = null;
    resetSseTimingState();
    cancelPendingPrefetch();
    clearCompensateTimer();

    setMessages([]);
    setServerSnapshot({ maxMessageId: 0, totalCount: 0 });
    setNextCursor(null);
    setListLoaded(false);
    setListError('');
    setSelectedId(null);
    setDetail(null);
    setHtml('');
    setHtmlPending(false);
    setDetailError('');
    setClearSnapshot(null);
    setDeleteTarget(null);
    setLoadingList(false);
    setLoadingMore(false);
    setLoadingDetail(false);
    setMailboxSseConnected(false);

    if (authenticated && address) {
      prefetchControllerRef.current = new AbortController();
      void loadMessages('initial', takeFirstPage?.());
    }
    return () => {
      currentAddress.current = '';
      cursorRef.current = null;
      loadedPagesRef.current = 1;
      mailboxSseConnectedRef.current = false;
      pendingListPerfRef.current = null;
      pendingDetailPerfRef.current = null;
      resetSseTimingState();
      cancelPendingPrefetch();
      clearCompensateTimer();
      cancelListRequests();
      detailRequest.current?.abort();
      detailRequest.current = null;
      verifyDetailRequest.current?.abort();
      verifyDetailRequest.current = null;
    };
  }, [
    authenticated,
    sessionGen,
    address,
    takeFirstPage,
    cancelListRequests,
    cancelPendingPrefetch,
    clearCompensateTimer,
    loadMessages,
    resetSseTimingState,
  ]);

  useEffect(() => {
    if (!authenticated || !address || initialMessageId !== undefined || typeof window.matchMedia !== 'function') return;
    const desktop = window.matchMedia('(min-width: 768px)');
    const syncPreview = () => {
      if (mobileOpen || currentAddress.current !== address) return;
      if (!desktop.matches || !supportsPreviewRef.current) {
        if (selectedIdRef.current !== null) handleBackToList();
        return;
      }
      const latest = messagesRef.current[0];
      if (latest && selectedIdRef.current === null) void loadDetailRef.current(latest.id);
    };
    syncPreview();
    desktop.addEventListener('change', syncPreview);
    return () => desktop.removeEventListener('change', syncPreview);
  }, [authenticated, address, initialMessageId, messages, mobileOpen, selectedId, handleBackToList]);

  // Dedicated per-mailbox SSE stream while drawer is open.
  useEffect(() => {
    if (!authenticated || !address || typeof EventSource === 'undefined') {
      mailboxSseConnectedRef.current = false;
      setMailboxSseConnected(false);
      return;
    }

    const expectedSessionGen = sessionGenRef.current;
    let closed = false;
    let firstReady = true;
    let disconnected = false;
    let offline = false;
    let needsRecalibrate = false;
    let connectClockGen = 0;
    let es: EventSource | null = null;
    let retryTimer: number | undefined;
    let oldFormatRefreshTimer: number | undefined;

    const calibrator = createSseClockCalibrator({
      fetchSample: fetchPerformanceClock,
      onMinRtt: (rttMs) => {
        if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
          return;
        }
        enqueuePerfMetric('sse_clock_rtt_ms', rttMs);
      },
    });
    clockCalibratorRef.current = calibrator;

    const handlePostConnectClock = () => {
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      if (needsRecalibrate) {
        needsRecalibrate = false;
        calibrator.recalibrate();
      } else {
        calibrator.triggerPostConnect(connectClockGen);
      }
    };

    const scheduleLegacyRefresh = () => {
      if (oldFormatRefreshTimer !== undefined) return;
      oldFormatRefreshTimer = window.setTimeout(() => {
        oldFormatRefreshTimer = undefined;
        if (!closed && isSessionCurrent(expectedSessionGen) && address === currentAddress.current) {
          void loadMessages('refresh');
        }
      }, 100);
    };

    const onOpen = () => {
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      handlePostConnectClock();
    };

    const onReady = () => {
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      mailboxSseConnectedRef.current = true;
      setMailboxSseConnected(true);
      handlePostConnectClock();
      // Drain global events received just before the dedicated stream became ready.
      const pending = compensateTimerRef.current?.action;
      clearCompensateTimer();
      const missedWindow = firstReady && !hasContinuousGlobalSse?.();
      firstReady = false;
      if (disconnected) void loadMessages('invalidate');
      else if (pending) void loadMessages(pending);
      else if (missedWindow) void loadMessages('refresh');
      disconnected = false;
    };

    const onNewMail = (ev: MessageEvent) => {
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      const receivedPerfMs = performance.now();
      const receivedUtcMs = getMonotonicUtcNowMs();
      mailboxSseConnectedRef.current = true;
      setMailboxSseConnected(true);
      handlePostConnectClock();

      const rawData = typeof ev.data === 'string' ? ev.data : '';
      const parsed = parseMailboxNewMailEvent(rawData);
      if (parsed.kind === 'message') {
        const incoming = parsed.message;
        if (!document.hidden) {
          const serverEmitMs = parseSseEmitMs(rawData);
          const transitMs = calibrator.estimateTransitMs(serverEmitMs, receivedUtcMs);
          if (transitMs !== null) {
            enqueuePerfMetric('sse_transit_ms', transitMs);
          }
          const hadOtpRendered =
            otpButtonRefs.current.get(incoming.id)?.isConnected === true ||
            measuredSseOtpIdsRef.current.has(incoming.id);
          if (incoming.otp && !hadOtpRendered) {
            enqueuePendingSseRender(pendingSseRendersRef.current, {
              msgId: incoming.id,
              address,
              sessionGen: expectedSessionGen,
              addressEpoch: addressEpochRef.current,
              receivedPerfMs,
            });
          } else if (!incoming.otp) {
            pendingSseRendersRef.current.delete(incoming.id);
          }
        }
        if (listRequest.current) {
          listRequest.current.livePushes.push(incoming);
        }
        const isNew = !messagesRef.current.some((item) => item.id === incoming.id);
        const nextResult = upsertMailMessage(messagesRef.current, incoming);
        if (isNew) {
          setArrivingRow(nextResult.items.find((item) => item.id === incoming.id) ?? null);
        }
        messagesRef.current = nextResult.items;
        setMessages(nextResult.items);
        if (supportsPreviewRef.current) {
          scheduleIdlePrefetch(address, nextResult.items);
        }
        return;
      }

      if (parsed.kind === 'addresses') {
        if (!matchesMailboxAddress(parsed.addresses, address)) return;
        scheduleLegacyRefresh();
        return;
      }

      scheduleLegacyRefresh();
    };

    const onMailboxChanged = () => {
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      mailboxSseConnectedRef.current = true;
      setMailboxSseConnected(true);
      void loadMessages('invalidate');
    };

    const onRevoked = () => {
      if (closed || !isSessionCurrent(expectedSessionGen)) return;
      handleSessionRevoked();
    };

    const disconnect = () => {
      if (!disconnected && !detailRequest.current && !verifyDetailRequest.current) {
        mailCache.invalidateAddress(address);
      }
      disconnected = true;
      needsRecalibrate = true;
      calibrator.invalidate();
      mailboxSseConnectedRef.current = false;
      setMailboxSseConnected(false);
    };
    const connect = () => {
      if (closed || offline || !isSessionCurrent(expectedSessionGen)) return;
      window.clearTimeout(retryTimer);
      es?.close();
      needsRecalibrate = false;
      connectClockGen = calibrator.startPreConnect();
      const nextEs = new EventSource(api.getEventsUrl(address), { withCredentials: true });
      es = nextEs;
      nextEs.addEventListener('open', () => { if (es === nextEs) onOpen(); });
      nextEs.addEventListener('ready', () => { if (es === nextEs) onReady(); });
      nextEs.addEventListener('new_mail', event => { if (es === nextEs) onNewMail(event as MessageEvent); });
      nextEs.addEventListener('mailbox_changed', () => { if (es === nextEs) onMailboxChanged(); });
      nextEs.addEventListener('revoked', () => { if (es === nextEs) onRevoked(); });
      nextEs.onerror = () => {
        if (closed || es !== nextEs || !isSessionCurrent(expectedSessionGen)) return;
        disconnect();
        if (nextEs.readyState === EventSource.CLOSED) {
          window.clearTimeout(retryTimer);
          retryTimer = window.setTimeout(connect, 5000);
        }
      };
    };

    connect();

    const onOffline = () => {
      if (closed || offline || !isSessionCurrent(expectedSessionGen)) return;
      offline = true;
      window.clearTimeout(retryTimer);
      window.clearTimeout(oldFormatRefreshTimer);
      oldFormatRefreshTimer = undefined;
      clearCompensateTimer();
      const old = es;
      es = null;
      old?.close();
      disconnect();
    };
    const onOnline = () => {
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      offline = false;
      if (!es || es.readyState === EventSource.CLOSED) connect();
      else if (!disconnected) void loadMessages('invalidate');
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        pendingSseRendersRef.current.clear();
        cancelSseRenderRaf();
        return;
      }
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      if (offline) {
        if (navigator.onLine) onOnline();
      } else if (!mailboxSseConnectedRef.current) {
        scheduleCompensateRefresh(address, 'invalidate');
      } else if (!calibrator.hasStarted()) {
        calibrator.recalibrate();
      }
    };

    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      closed = true;
      calibrator.dispose();
      if (clockCalibratorRef.current === calibrator) {
        clockCalibratorRef.current = null;
      }
      mailboxSseConnectedRef.current = false;
      setMailboxSseConnected(false);
      window.clearTimeout(retryTimer);
      window.clearTimeout(oldFormatRefreshTimer);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      es?.close();
      es = null;
    };
  }, [
    authenticated,
    sessionGen,
    address,
    cancelSseRenderRaf,
    clearCompensateTimer,
    handleSessionRevoked,
    hasContinuousGlobalSse,
    isSessionCurrent,
    loadMessages,
    scheduleCompensateRefresh,
    scheduleIdlePrefetch,
  ]);

  // Drop overlapping timer ticks at the source, never a real event or a delayed retry.
  const pollMailbox = useCallback(() => {
    if (
      mailboxSseConnectedRef.current ||
      listRequest.current?.action === 'poll' ||
      listRetryTimer.current !== null ||
      compensateTimerRef.current
    ) return;
    void loadMessages('poll');
  }, [loadMessages]);

  // Fallback to global SSE (and AuthContext's 5s poll when global SSE is also down)
  // only while the per-mailbox SSE stream is disconnected.
  useEffect(() => {
    if (!authenticated || !address) return;
    const unsubscribe = subscribeMail((addresses, source) => {
      if (mailboxSseConnectedRef.current) return;
      if (source === 'poll') return pollMailbox();
      if (!matchesMailboxAddress(addresses, address)) return;
      scheduleCompensateRefresh(address, addresses.length ? 'refresh' : 'invalidate');
    });
    return () => {
      unsubscribe();
    };
  }, [authenticated, sessionGen, address, pollMailbox, subscribeMail, scheduleCompensateRefresh]);

  // Polling compensation ONLY when global SSE is healthy (so AuthContext's 5s timer is inactive)
  // while per-mailbox SSE is disconnected, ensuring a single 5s trigger across all disconnect modes.
  useEffect(() => {
    if (!authenticated || !address || !sseConnected || mailboxSseConnected) return;
    const expectedSessionGen = sessionGenRef.current;
    const pollTimer = window.setInterval(() => {
      if (
        !document.hidden &&
        isSessionCurrent(expectedSessionGen) &&
        address === currentAddress.current
      ) {
        pollMailbox();
      }
    }, 5000);
    return () => {
      window.clearInterval(pollTimer);
    };
  }, [authenticated, sessionGen, address, sseConnected, mailboxSseConnected, isSessionCurrent, pollMailbox]);

  // Record list_ms only after real list content has rendered.
  useEffect(() => {
    const pending = pendingListPerfRef.current;
    if (
      !authenticated ||
      !pending ||
      pending.address !== address ||
      !listLoaded ||
      loadingList ||
      listError
    ) {
      return;
    }
    const expectedSessionGen = sessionGenRef.current;
    const rafId = window.requestAnimationFrame(() => {
      if (!isSessionCurrent(expectedSessionGen) || pendingListPerfRef.current !== pending) return;
      pendingListPerfRef.current = null;
      recordPerf('list_ms', Math.max(0, performance.now() - pending.startedAt));
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [authenticated, address, listLoaded, loadingList, listError, messages, isSessionCurrent]);

  // Record detail_ms / cached_ms only after real detail content has rendered.
  useEffect(() => {
    const pending = pendingDetailPerfRef.current;
    if (
      !authenticated ||
      !pending ||
      pending.address !== address ||
      selectedId !== pending.msgId ||
      !detail ||
      detail.id !== pending.msgId ||
      loadingDetail ||
      detailError
    ) {
      return;
    }
    if (detail.has_html && viewMode === 'html' && htmlPending && !html) {
      return;
    }
    const expectedSessionGen = sessionGenRef.current;
    const rafId = window.requestAnimationFrame(() => {
      if (!isSessionCurrent(expectedSessionGen) || pendingDetailPerfRef.current !== pending) return;
      pendingDetailPerfRef.current = null;
      recordPerf(pending.name, Math.max(0, performance.now() - pending.startedAt));
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
    authenticated,
    address,
    selectedId,
    detail,
    loadingDetail,
    detailError,
    viewMode,
    htmlPending,
    html,
    isSessionCurrent,
  ]);

  const handleMarkAllRead = async () => {
    const expectedSessionGen = sessionGenRef.current;
    if (!isSessionCurrent(expectedSessionGen) || !address) return;
    const targetAddress = address;
    const maxKnownId = messagesRef.current.reduce(
      (maxId, item) => (item.id > maxId ? item.id : maxId),
      serverSnapshot.maxMessageId
    );
    try {
      await api.markAllRead(targetAddress);
      if (!isSessionCurrent(expectedSessionGen) || targetAddress !== currentAddress.current) return;
      if (selectedIdRef.current !== null && selectedIdRef.current <= maxKnownId) {
        setSelectedUnread(false);
      }
      messagesRef.current = messagesRef.current.map((m) =>
        maxKnownId <= 0 || m.id <= maxKnownId ? { ...m, unread: false } : m
      );
      setMessages(messagesRef.current);
      for (const item of messagesRef.current) {
        if (maxKnownId <= 0 || item.id <= maxKnownId) {
          markedReadIdsRef.current.add(item.id);
        }
      }
      if (isVaulted) refreshVaultUnread();
      else refreshUnread();
      toast.success('已全部标为已读');
    } catch (err) {
      if (isSessionCurrent(expectedSessionGen)) {
        toast.error(err instanceof Error ? err.message : '操作失败');
      }
    }
  };

  const handleClearAll = async () => {
    const expectedSessionGen = sessionGenRef.current;
    const snapshot = clearSnapshot;
    if (
      !isSessionCurrent(expectedSessionGen) ||
      !snapshot ||
      snapshot.address !== address ||
      snapshot.maxMessageId <= 0
    ) {
      setClearSnapshot(null);
      return;
    }
    try {
      await api.clearMessages(snapshot.address, snapshot.maxMessageId);
      mailCache.invalidateAddress(snapshot.address);
      if (!isSessionCurrent(expectedSessionGen) || snapshot.address !== currentAddress.current) {
        return;
      }
      markedReadIdsRef.current.clear();
      if (selectedIdRef.current !== null && selectedIdRef.current <= snapshot.maxMessageId) {
        handleBackToList();
      }
      // The deletion snapshot excludes newer arrivals. Keep those visible.
      const remaining = messagesRef.current.filter((m) => m.id > snapshot.maxMessageId);
      messagesRef.current = remaining;
      for (const id of Array.from(pendingSseRendersRef.current.keys())) {
        if (id <= snapshot.maxMessageId) {
          pendingSseRendersRef.current.delete(id);
        }
      }
      for (const id of Array.from(measuredSseOtpIdsRef.current.values())) {
        if (id <= snapshot.maxMessageId) {
          measuredSseOtpIdsRef.current.delete(id);
        }
      }
      loadedPagesRef.current = 1;
      setMessages(remaining);
      setServerSnapshot({ maxMessageId: 0, totalCount: 0 });
      cursorRef.current = null;
      setNextCursor(null);
      setListLoaded(false);
      void loadMessages('manual');
      if (isVaulted) refreshVaultUnread();
      else refreshUnread();
      toast.success('已清空邮件');
    } catch (err) {
      if (isSessionCurrent(expectedSessionGen)) {
        toast.error(err instanceof Error ? err.message : '清空失败');
      }
    } finally {
      if (isSessionCurrent(expectedSessionGen) && snapshot.address === currentAddress.current) {
        setClearSnapshot(null);
      }
    }
  };

  const handleDeleteMessage = async () => {
    const expectedSessionGen = sessionGenRef.current;
    const target = deleteTarget;
    const targetAddress = address;
    if (!isSessionCurrent(expectedSessionGen) || !targetAddress || !target) return;
    try {
      await api.deleteMessage(target.id, targetAddress);
      mailCache.invalidateMessage(targetAddress, target.id);
      if (!isSessionCurrent(expectedSessionGen) || targetAddress !== currentAddress.current) return;
      markedReadIdsRef.current.delete(target.id);
      if (listRequest.current) {
        listRequest.current.deletedIds.add(target.id);
        // The in-flight count and cursor may be from either side of the deletion.
        pendingRefresh.current = mergeRefresh(pendingRefresh.current, 'refresh');
      }
      messagesRef.current = messagesRef.current.filter((m) => m.id !== target.id);
      pendingSseRendersRef.current.delete(target.id);
      measuredSseOtpIdsRef.current.delete(target.id);
      otpButtonRefs.current.delete(target.id);
      setMessages(messagesRef.current);
      setServerSnapshot((prev) =>
        target.id <= prev.maxMessageId
          ? { ...prev, totalCount: Math.max(0, prev.totalCount - 1) }
          : prev
      );
      if (selectedIdRef.current === target.id) {
        handleBackToList();
      }
      setDeleteTarget(null);
      if (isVaulted) refreshVaultUnread();
      else refreshUnread();
      toast.success('已删除邮件');
    } catch (err) {
      if (isSessionCurrent(expectedSessionGen)) {
        toast.error(err instanceof Error ? err.message : '删除失败');
      }
    }
  };

  const canClear = listLoaded && serverSnapshot.totalCount > 0 && serverSnapshot.maxMessageId > 0;
  const selectedListItem = useMemo(() =>
    selectedId !== null ? messages.find(m => m.id === selectedId) ?? null : null, [messages, selectedId]);
  // A refresh may move the open message beyond the loaded pages.
  useEffect(() => {
    if (selectedListItem) setSelectedUnread(selectedListItem.unread);
  }, [selectedListItem]);
  // 刷新后列表可能只回到首屏，已保留的当前详情仍可作为真实删除目标。
  const normalizedAddress = normalizeMailAddress(address);
  const normalizedDetailAddress = detail ? normalizeMailAddress(detail.address) : '';
  const detailDeleteTarget: DeleteTarget | null =
    selectedId !== null &&
    detail !== null &&
    selectedId === detail.id &&
    normalizedAddress !== '' &&
    normalizedAddress === normalizedDetailAddress &&
    isSessionCurrent(sessionGen)
      ? { id: detail.id, subject: detail.subject }
      : null;
  const deleteDetailTarget: DeleteTarget | null =
    detailDeleteTarget ??
    (selectedListItem
      ? { id: selectedListItem.id, subject: selectedListItem.subject }
      : null);

  // A detail render, view switch or toolbar copy does not touch the message rail.
  const listCopy = copiedKey?.startsWith('list:') ? copiedKey : null;
  const messageRows = useMemo(() => messages.map((msg, index) => {
    const copyKey = `list:${address}:${msg.id}`;
    const row = (
      <InboxMessageRow
        key={copyKey}
        id={msg.id}
        from={msg.from}
        received_at={msg.received_at}
        subject={msg.subject}
        unread={msg.unread}
        otp={msg.otp}
        latest={index === 0}
        arriving={msg === arrivingRow}
        active={selectedId === msg.id}
        copyKey={copyKey}
        copied={listCopy === copyKey}
        onSelect={handleSelectMessage}
        onDelete={setDeleteTarget}
        onHoverStart={handleHoverStart}
        onHoverEnd={handleHoverEnd}
        onCopy={handleCopyWithCheck}
        onOtpRef={handleOtpButtonRef}
      />
    );
    return msg.id === initialMessageId ? (
      <div key={copyKey} ref={directRowRef} className="contents">{row}</div>
    ) : row;
  }), [
    messages, address, arrivingRow, selectedId, listCopy, initialMessageId,
    handleSelectMessage, handleHoverStart, handleHoverEnd, handleCopyWithCheck, handleOtpButtonRef,
  ]);

  const liveConnected = mailboxSseConnected || sseConnected;
  const addressCopyKey = `address:${address}`;
  const copyAnnouncement =
    copiedKey === null
      ? ''
      : copiedKey.startsWith('address:')
        ? '邮箱地址已复制'
        : '验证码已复制';

  return (
    <>
      <Sheet open={Boolean(inboxTarget)} onOpenChange={(open) => !open && closeInbox()}>
        <SheetContent
          side="right"
          showCloseButton={false}
          onOpenAutoFocus={(e: Event) => {
            e.preventDefault();
            if (mobileOriginRef.current?.direct && entryFocusRef.current?.isConnected) return;
            drawerFocusRef.current?.focus({ preventScroll: true });
          }}
          className="inbox-drawer-r51"
          aria-keyshortcuts="J K"
          onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
            if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey ||
              event.shiftKey || event.nativeEvent.isComposing || !messages.length ||
              !(event.target instanceof HTMLElement) || !event.currentTarget.contains(event.target) ||
              event.target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="textbox"], [role="combobox"]')) return;
            const key = event.key.toLowerCase();
            if (key !== 'j' && key !== 'k') return;
            if (window.getSelection()?.isCollapsed === false) return;
            event.preventDefault();
            const index = messages.findIndex(item => item.id === selectedId);
            const next = index < 0 ? 0 : index + (key === 'j' ? 1 : -1);
            const target = messages[next];
            if (!target) return;
            const row = drawerFocusRef.current?.querySelector<HTMLElement>(`[data-message-id="${target.id}"]`);
            if (row?.getClientRects().length) {
              row.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
              const button = row.querySelector<HTMLElement>('.inbox-drawer-thread-hit');
              if (button && event.target.closest('.inbox-drawer-rail-list')) {
                button.focus({ preventScroll: true });
              }
              rowTriggerRef.current = button;
            }
            handleSelectMessage(target.id);
          }}
        >
          <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            <span key={copyAnnounceSeq}>{copyAnnouncement}</span>
          </div>
          <InboxToolbar
            address={address}
            isVaulted={isVaulted}
            copied={copiedKey === addressCopyKey}
            onCopy={() => void handleCopyWithCheck(addressCopyKey, address)}
            onMarkAllRead={handleMarkAllRead}
            onRefresh={() => void loadMessages('manual')}
            onClear={() => {
              if (canClear) setClearSnapshot({ address, ...serverSnapshot });
            }}
            canClear={canClear}
            loading={loadingList}
          />
          {/* Two-column reading layout on md+, single-pane toggle on mobile */}
          <div className="inbox-drawer-reader" ref={drawerFocusRef} tabIndex={-1}>
            <div
              className={`inbox-drawer-rail${mobileOpen ? ' is-hidden-mobile' : ''}`}
            >
              <ScrollArea className="mail-scroll-rail h-full">
                <div
                  className="inbox-drawer-rail-list"
                  onClickCapture={captureRowTrigger}
                  onKeyDownCapture={captureRowTrigger}
                  onClick={() => { rowTriggerRef.current = null; }}
                  onKeyDown={() => { rowTriggerRef.current = null; }}
                >
                  {loadingList && messages.length === 0 ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <div key={i} className="inbox-drawer-skeleton">
                        <Skeleton className="h-4 w-4/5" />
                        <Skeleton className="mt-2 h-3 w-3/5" />
                      </div>
                    ))
                  ) : messages.length === 0 ? (
                    <div className="inbox-drawer-empty">
                      <MailOpen className="size-8 opacity-40" strokeWidth={1.7} />
                      {listError ? (
                        <>
                          <p role="alert" style={{ color: 'var(--ds-status-danger-text)' }}>
                            {listError}
                          </p>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={loadingList}
                            onClick={() => void loadMessages('manual')}
                          >
                            {loadingList ? (
                              <RefreshCw className="size-3 motion-safe:animate-spin" strokeWidth={1.7} />
                            ) : null}
                            重试
                          </Button>
                        </>
                      ) : (
                        <p>暂无邮件 · {liveConnected ? '实时接收中' : '定时检查中'}</p>
                      )}
                    </div>
                  ) : (
                    <>
                      {messageRows}
                      <ListHoverPill selector=".inbox-message-row" />

                      {nextCursor ? (
                        <div className="pt-1">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="inbox-drawer-load-more"
                            disabled={loadingMore}
                            onClick={() => void loadMessages('more')}
                          >
                            {loadingMore ? (
                              <RefreshCw className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                            ) : null}
                            加载更多
                          </Button>
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </ScrollArea>
            </div>

            <div
              ref={letterRef}
              className={`inbox-drawer-letter${mobileOpen ? ' is-open-mobile' : ''}`}
            >
              {!selectedId ? (
                messages.length > 0 ? (
                  <div className="inbox-drawer-empty-state">
                    <MailOpen className="size-8 opacity-35" strokeWidth={1.7} />
                    <p>从左侧选择一封邮件查看正文</p>
                  </div>
                ) : loadingList ? (
                  <div className="inbox-drawer-empty-state">
                    <RefreshCw className="size-5 motion-safe:animate-spin opacity-45" strokeWidth={1.7} />
                    <p>正在加载邮件…</p>
                  </div>
                ) : listError ? (
                  <div className="inbox-drawer-empty-state">
                    <p role="alert" style={{ color: 'var(--ds-status-danger-text)' }}>
                      {listError}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={loadingList}
                      onClick={() => void loadMessages('manual')}
                    >
                      重试
                    </Button>
                  </div>
                ) : (
                  <div className="inbox-drawer-empty-state">
                    <MailOpen className="size-8 opacity-35" strokeWidth={1.7} />
                    <p>邮件正文会显示在这里</p>
                  </div>
                )
              ) : loadingDetail ? (
                <div className="inbox-drawer-detail-loading">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="inbox-drawer-back"
                    onClick={handleReaderBack}
                  >
                    <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                    返回列表
                  </Button>
                  <div className="inbox-drawer-detail-placeholder">
                    <Skeleton className="h-5 w-2/3" />
                    <Skeleton className="h-3 w-1/2" />
                    <Skeleton className="mt-4 h-48 w-full" />
                  </div>
                </div>
              ) : detailError ? (
                <div className="inbox-drawer-detail-state">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="inbox-drawer-back"
                    onClick={handleReaderBack}
                  >
                    <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                    返回列表
                  </Button>
                  <p
                    role="alert"
                    className="max-w-sm text-xs"
                    style={{ color: 'var(--ds-status-danger-text)' }}
                  >
                    {detailError}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      if (legacyOpenFailed) handleSelectMessage(selectedId);
                      else void loadDetail(selectedId, 'preview');
                    }}
                  >
                    {legacyOpenFailed ? '重新打开并标为已读' : '重试'}
                  </Button>
                </div>
              ) : detail ? (
                <InboxReader
                  key={detail.id}
                  address={address}
                  detail={detail}
                  html={html}
                  htmlPending={htmlPending}
                  viewMode={viewMode}
                  onViewMode={(mode) => setViewMode(mode === 'html' && !html ? 'text' : mode)}
                  copiedKey={copiedKey}
                  onCopy={handleCopyWithCheck}
                  onBack={handleReaderBack}
                  onDelete={() => deleteDetailTarget && setDeleteTarget(deleteDetailTarget)}
                  canDelete={Boolean(deleteDetailTarget)}
                  previewOnly={supportsPreviewRef.current && (selectedListItem?.unread ?? selectedUnread)}
                  onMarkRead={() => handleSelectMessage(detail.id)}
                />
              ) : null}
            </div>
          </div>
        </SheetContent>
      </Sheet>

      <ConfirmDialog
        open={Boolean(clearSnapshot)}
        onOpenChange={(o) => !o && setClearSnapshot(null)}
        title="清空邮件历史"
        description={
          isVaulted
            ? `确定清空 ${clearSnapshot?.address || address} 下的全部 ${clearSnapshot?.totalCount ?? serverSnapshot.totalCount} 封邮件吗？\n自用受保护邮箱仅清空邮件记录，不会删除邮箱本身。`
            : `确定清空 ${clearSnapshot?.address || address} 下的全部 ${clearSnapshot?.totalCount ?? serverSnapshot.totalCount} 封邮件吗？此操作不可恢复。`
        }
        confirmLabel="清空"
        destructive
        onConfirm={handleClearAll}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title="删除邮件"
        description={`确定删除这封邮件吗？\n${deleteTarget?.subject || ''}`}
        confirmLabel="删除"
        destructive
        onConfirm={handleDeleteMessage}
      />
    </>
  );
}
