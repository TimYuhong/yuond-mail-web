import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCheck,
  Copy,
  Eraser,
  MailOpen,
  Paperclip,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import JellyRadio from '@/components/JellyRadio';
import { ConfirmDialog } from './ConfirmDialog';
import { StatusPill } from './MailBadges';
import { INBOX_PAGE_SIZE as PAGE_SIZE, useAuth, type InboxListPrefetch } from '../context/AuthContext';
import { ApiError, api } from '../lib/api';
import { formatBytes, formatShortTime } from '../lib/format';
import { mailCache, type CachedMailContent } from '../lib/mailCache';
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

type IdleScheduleHandle = { kind: 'idle' | 'timeout'; id: number };

interface ServerSnapshot {
  maxMessageId: number;
  totalCount: number;
}

interface PendingListRequest {
  controller: AbortController;
  foreground: boolean;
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
    copyWithFeedback,
    refreshUnread,
    subscribeMail,
    handleSessionRevoked,
  } = useAuth();
  const address = inboxTarget?.address || '';
  const isVaulted = Boolean(inboxTarget?.isVaulted);
  const takeFirstPage = inboxTarget?.takeFirstPage;

  const [messages, setMessages] = useState<MailListItem[]>([]);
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
  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [html, setHtml] = useState('');
  const [htmlPending, setHtmlPending] = useState(false);
  const [viewMode, setViewMode] = useState<'html' | 'text'>('html');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');

  const [clearSnapshot, setClearSnapshot] = useState<{
    address: string;
    maxMessageId: number;
    totalCount: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MailListItem | null>(null);

  const listRequest = useRef<PendingListRequest | null>(null);
  const loadMoreRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const verifyDetailRequest = useRef<AbortController | null>(null);
  const prefetchControllerRef = useRef<AbortController | null>(null);
  const idlePrefetchHandleRef = useRef<IdleScheduleHandle | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const compensateTimerRef = useRef<number | null>(null);

  const authenticatedRef = useRef(authenticated);
  const sessionGenRef = useRef(sessionGen);
  authenticatedRef.current = authenticated;
  sessionGenRef.current = sessionGen;

  const currentAddress = useRef(address);
  const listEpochRef = useRef(0);
  const loadedPagesRef = useRef(1);
  const mailboxSseConnectedRef = useRef(false);
  const supportsPreviewRef = useRef(false);
  const selectedIdRef = useRef<number | null>(null);
  const detailRef = useRef<MailDetail | null>(null);
  const messagesRef = useRef<MailListItem[]>([]);
  const markedReadIdsRef = useRef(new Set<number>());
  const loadDetailRef = useRef<(msgId: number) => Promise<void>>(async () => {});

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

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    detailRef.current = detail;
  }, [detail]);

  const cancelPendingPrefetch = useCallback(() => {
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
      window.clearTimeout(compensateTimerRef.current);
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

  const invalidateAddressDetailState = useCallback(
    (targetAddress: string) => {
      cancelPendingPrefetch();
      detailRequest.current?.abort();
      detailRequest.current = null;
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

  const fetchPreviewContent = useCallback(
    async (
      targetAddress: string,
      msgId: number,
      signal: AbortSignal
    ): Promise<CachedMailContent> => {
      const d = await api.getMessageDetail(msgId, targetAddress, { preview: true, signal });
      const inlineHtml = typeof d.html === 'string' ? d.html : null;
      return {
        detail: d,
        html: inlineHtml ?? '',
        htmlResolved: inlineHtml !== null || !d.has_html,
      };
    },
    []
  );

  const prefetchMessage = useCallback(
    async (targetAddress: string, msgId: number) => {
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
    [fetchPreviewContent, isSessionCurrent]
  );

  const scheduleIdlePrefetch = useCallback(
    (targetAddress: string, items: MailListItem[]) => {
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
      const currentItem = messagesRef.current.find((m) => m.id === msgId);
      const wasUnread = currentItem ? currentItem.unread : true;
      const shouldRequestMark = !markedReadIdsRef.current.has(msgId) && wasUnread;
      markedReadIdsRef.current.add(msgId);
      messagesRef.current = messagesRef.current.map((m) =>
        m.id === msgId ? { ...m, unread: false } : m
      );
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, unread: false } : m)));
      if (!shouldRequestMark) return;
      void api
        .markMessageRead(msgId, targetAddress)
        .then(() => {
          if (!isSessionCurrent(expectedSessionGen)) return;
          if (!isVaulted) refreshUnread();
        })
        .catch(() => {
          markedReadIdsRef.current.delete(msgId);
          if (!isSessionCurrent(expectedSessionGen)) return;
          if (targetAddress !== currentAddress.current) return;
          if (wasUnread) {
            messagesRef.current = messagesRef.current.map((m) =>
              m.id === msgId ? { ...m, unread: true } : m
            );
            setMessages((prev) =>
              prev.map((m) => (m.id === msgId ? { ...m, unread: true } : m))
            );
          }
          toast.error('标记已读失败，请刷新重试');
        });
    },
    [isSessionCurrent, isVaulted, refreshUnread]
  );

  const verifySelectedMessage = useCallback(
    async (targetAddress: string, msgId: number, expectedSessionGen: number) => {
      verifyDetailRequest.current?.abort();
      const controller = new AbortController();
      verifyDetailRequest.current = controller;
      const cacheEpoch = mailCache.getSessionEpoch();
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
          if (content.htmlResolved) {
            setHtml(content.html);
            setViewMode(d.has_html && Boolean(content.html) ? 'html' : 'text');
            setHtmlPending(false);
          } else {
            setViewMode(d.has_html ? 'html' : 'text');
            const fallbackHtml = await api
              .getMessageHtml(msgId, targetAddress, controller.signal)
              .catch(() => '');
            if (
              controller.signal.aborted ||
              !isSessionCurrent(expectedSessionGen) ||
              targetAddress !== currentAddress.current ||
              selectedIdRef.current !== msgId
            ) {
              return;
            }
            setHtml(fallbackHtml);
            setHtmlPending(false);
            if (fallbackHtml) {
              mailCache.set(
                targetAddress,
                msgId,
                { detail: d, html: fallbackHtml, htmlResolved: true },
                cacheEpoch
              );
            } else {
              setViewMode('text');
            }
          }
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
          setDetailError(err instanceof Error ? err.message : '读取邮件失败');
        }
      } finally {
        if (verifyDetailRequest.current === controller) {
          verifyDetailRequest.current = null;
        }
      }
    },
    [fetchPreviewContent, handleBackToList, isSessionCurrent]
  );

  const loadMessages = useCallback(
    async (
      silent = false,
      options?: {
        invalidateCache?: boolean;
        preservePagination?: boolean;
        listPrefetch?: InboxListPrefetch;
      }
    ) => {
      const expectedSessionGen = sessionGenRef.current;
      if (!isSessionCurrent(expectedSessionGen) || !address || address !== currentAddress.current) {
        return;
      }

      const prefetched = options?.listPrefetch;
      const shouldInvalidate = Boolean(options?.invalidateCache);
      const preservePagination = Boolean(options?.preservePagination);
      const targetPages = preservePagination ? Math.max(1, loadedPagesRef.current) : 1;

      if (shouldInvalidate) {
        invalidateAddressDetailState(address);
      }
      loadMoreRequest.current?.abort();
      loadMoreRequest.current = null;
      setLoadingMore(false);
      listEpochRef.current += 1;

      const foreground = !silent || Boolean(listRequest.current?.foreground);
      if (!silent && !pendingListPerfRef.current) {
        pendingListPerfRef.current = {
          address,
          startedAt: prefetched?.startedAt ?? performance.now(),
        };
      }

      listRequest.current?.controller.abort();
      const controller = prefetched?.controller ?? new AbortController();
      const reqState: PendingListRequest = {
        controller,
        foreground,
        livePushes: [],
        deletedIds: new Set<number>(),
      };
      listRequest.current = reqState;
      if (!silent) setLoadingList(true);

      try {
        const res = prefetched
          ? await prefetched.response
          : await api.listMessages(address, {
              limit: PAGE_SIZE,
              signal: controller.signal,
            });
        if (
          controller.signal.aborted ||
          !isSessionCurrent(expectedSessionGen) ||
          address !== currentAddress.current
        ) {
          return;
        }

        const canPreview = hasServerPreviewSupport(res);
        supportsPreviewRef.current = canPreview;

        const rawPageOne = Array.isArray(res.messages) ? res.messages : [];
        const authoritativeTotal = Math.max(0, Number(res.total_count ?? rawPageOne.length));
        const authoritativeMaxId = Math.max(0, Number(res.max_message_id || 0));
        let cursor =
          typeof res.next_cursor === 'string' && res.next_cursor.length > 0
            ? res.next_cursor
            : null;

        let accumulated = rawPageOne;
        let fetchedPages = 1;

        if (preservePagination && targetPages > 1 && cursor) {
          while (fetchedPages < targetPages && cursor) {
            try {
              const nextRes = await api.listMessages(address, {
                limit: PAGE_SIZE,
                cursor,
                signal: controller.signal,
              });
              if (
                controller.signal.aborted ||
                !isSessionCurrent(expectedSessionGen) ||
                address !== currentAddress.current
              ) {
                return;
              }
              const pageItems = Array.isArray(nextRes.messages) ? nextRes.messages : [];
              accumulated = appendMailPage(accumulated, pageItems);
              fetchedPages += 1;
              cursor =
                typeof nextRes.next_cursor === 'string' &&
                nextRes.next_cursor.length > 0 &&
                nextRes.next_cursor !== cursor
                  ? nextRes.next_cursor
                  : null;
            } catch {
              if (controller.signal.aborted) return;
              break;
            }
          }
        }

        loadedPagesRef.current = fetchedPages;

        if (authoritativeTotal === 0) {
          mailCache.invalidateAddress(address);
        }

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
        setNextCursor(cursor);
        setListLoaded(true);
        setListError('');

        const activeSelectedId = selectedIdRef.current;
        if (activeSelectedId !== null && (shouldInvalidate || authoritativeTotal === 0)) {
          if (authoritativeTotal === 0) {
            handleBackToList();
          } else if (items.some((item) => item.id === activeSelectedId)) {
            if (detailRef.current?.id !== activeSelectedId) {
              void loadDetailRef.current(activeSelectedId);
            }
          } else if (!canPreview || cursor === null) {
            handleBackToList();
          } else {
            void verifySelectedMessage(address, activeSelectedId, expectedSessionGen);
          }
        }

        if (canPreview && items.length > 0) {
          scheduleIdlePrefetch(address, items);
        }
      } catch (err) {
        if (
          !controller.signal.aborted &&
          foreground &&
          isSessionCurrent(expectedSessionGen) &&
          address === currentAddress.current
        ) {
          pendingListPerfRef.current = null;
          const msg = err instanceof Error ? err.message : '加载邮件失败';
          setListLoaded(false);
          setServerSnapshot({ maxMessageId: 0, totalCount: 0 });
          setNextCursor(null);
          setListError(msg);
          toast.error(msg);
        }
      } finally {
        if (
          !controller.signal.aborted &&
          listRequest.current === reqState &&
          isSessionCurrent(expectedSessionGen)
        ) {
          listRequest.current = null;
          setLoadingList(false);
        }
      }
    },
    [
      address,
      handleBackToList,
      invalidateAddressDetailState,
      isSessionCurrent,
      scheduleIdlePrefetch,
      verifySelectedMessage,
    ]
  );

  const loadMoreMessages = useCallback(async () => {
    const expectedSessionGen = sessionGenRef.current;
    if (
      !isSessionCurrent(expectedSessionGen) ||
      !address ||
      address !== currentAddress.current ||
      !nextCursor ||
      loadingMore
    ) {
      return;
    }
    const cursor = nextCursor;
    const epoch = listEpochRef.current;

    loadMoreRequest.current?.abort();
    const controller = new AbortController();
    loadMoreRequest.current = controller;
    setLoadingMore(true);

    try {
      const res = await api.listMessages(address, {
        limit: PAGE_SIZE,
        cursor,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        !isSessionCurrent(expectedSessionGen) ||
        address !== currentAddress.current ||
        epoch !== listEpochRef.current
      ) {
        return;
      }

      const pageItems = Array.isArray(res.messages) ? res.messages : [];
      const next =
        typeof res.next_cursor === 'string' &&
        res.next_cursor.length > 0 &&
        res.next_cursor !== cursor
          ? res.next_cursor
          : null;

      loadedPagesRef.current += 1;
      messagesRef.current = appendMailPage(messagesRef.current, pageItems);
      setMessages((prev) => appendMailPage(prev, pageItems));
      setNextCursor(next);
    } catch (err) {
      if (
        !controller.signal.aborted &&
        isSessionCurrent(expectedSessionGen) &&
        address === currentAddress.current &&
        epoch === listEpochRef.current
      ) {
        toast.error(err instanceof Error ? err.message : '加载更多邮件失败');
      }
    } finally {
      if (loadMoreRequest.current === controller) {
        loadMoreRequest.current = null;
        if (isSessionCurrent(expectedSessionGen)) {
          setLoadingMore(false);
        }
      }
    }
  }, [address, isSessionCurrent, loadingMore, nextCursor]);

  const loadDetail = useCallback(
    async (msgId: number) => {
      const expectedSessionGen = sessionGenRef.current;
      if (!isSessionCurrent(expectedSessionGen) || !address) return;
      const startedAt = performance.now();
      const cacheEpoch = mailCache.getSessionEpoch();
      detailRequest.current?.abort();
      verifyDetailRequest.current?.abort();
      verifyDetailRequest.current = null;
      const request = new AbortController();
      detailRequest.current = request;
      const { signal } = request;
      setSelectedId(msgId);
      selectedIdRef.current = msgId;

      const cached = mailCache.get(address, msgId);
      if (cached && cached.htmlResolved) {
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
        if (supportsPreviewRef.current) {
          markOpenedRead(msgId, address);
        }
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
      setHtmlPending(true);

      try {
        if (supportsPreviewRef.current) {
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
          markOpenedRead(msgId, address);

          if (content.htmlResolved) {
            setHtml(content.html);
            setViewMode(d.has_html && Boolean(content.html) ? 'html' : 'text');
            setHtmlPending(false);
            if (d.has_html && !content.html) {
              toast.error('网页预览加载失败，已切换到纯文本');
            }
          } else {
            setViewMode(d.has_html ? 'html' : 'text');
            const fallbackHtml = await api.getMessageHtml(msgId, address, signal).catch(() => '');
            if (
              signal.aborted ||
              !isSessionCurrent(expectedSessionGen) ||
              address !== currentAddress.current
            ) {
              return;
            }
            setHtml(fallbackHtml);
            setHtmlPending(false);
            if (fallbackHtml) {
              mailCache.set(
                address,
                msgId,
                { detail: d, html: fallbackHtml, htmlResolved: true },
                cacheEpoch
              );
            } else {
              setViewMode('text');
              if (d.has_html) toast.error('网页预览加载失败，已切换到纯文本');
            }
          }
          return;
        }

        // Legacy server path: keep parallel detail + HTML requests without preview=1 or /read.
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
        detailRef.current = d;
        setDetail(d);
        setLoadingDetail(false);
        setViewMode(d.has_html ? 'html' : 'text');
        messagesRef.current = messagesRef.current.map((m) =>
          m.id === msgId ? { ...m, unread: false } : m
        );
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, unread: false } : m)));
        if (!isVaulted) refreshUnread();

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
          const msg = err instanceof Error ? err.message : '读取邮件失败';
          setDetailError(msg);
          toast.error(msg);
          setLoadingDetail(false);
          setHtmlPending(false);
          request.abort();
        }
      } finally {
        if (
          !signal.aborted &&
          detailRequest.current === request &&
          isSessionCurrent(expectedSessionGen)
        ) {
          setHtmlPending(false);
        }
      }
    },
    [address, fetchPreviewContent, isSessionCurrent, isVaulted, markOpenedRead, refreshUnread]
  );

  loadDetailRef.current = loadDetail;

  const scheduleCompensateRefresh = useCallback(
    (targetAddress: string, invalidateCache: boolean) => {
      if (compensateTimerRef.current !== null) return;
      const expectedSessionGen = sessionGenRef.current;
      compensateTimerRef.current = window.setTimeout(() => {
        compensateTimerRef.current = null;
        if (
          !isSessionCurrent(expectedSessionGen) ||
          targetAddress !== currentAddress.current ||
          mailboxSseConnectedRef.current
        ) {
          return;
        }
        void loadMessages(true, {
          invalidateCache,
          preservePagination: true,
        });
      }, 120);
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
    listEpochRef.current += 1;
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
    listRequest.current?.controller.abort();
    listRequest.current = null;
    loadMoreRequest.current?.abort();
    loadMoreRequest.current = null;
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
  }, [authenticated, sessionGen, cancelPendingPrefetch, clearCompensateTimer, resetSseTimingState]);

  // Reset state and load page 1 whenever address changes.
  useEffect(() => {
    currentAddress.current = address;
    listEpochRef.current += 1;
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
      void loadMessages(false, { listPrefetch: takeFirstPage?.() });
    }
    return () => {
      currentAddress.current = '';
      listEpochRef.current += 1;
      loadedPagesRef.current = 1;
      mailboxSseConnectedRef.current = false;
      pendingListPerfRef.current = null;
      pendingDetailPerfRef.current = null;
      resetSseTimingState();
      cancelPendingPrefetch();
      clearCompensateTimer();
      listRequest.current?.controller.abort();
      listRequest.current = null;
      loadMoreRequest.current?.abort();
      loadMoreRequest.current = null;
      detailRequest.current?.abort();
      detailRequest.current = null;
      verifyDetailRequest.current?.abort();
      verifyDetailRequest.current = null;
    };
  }, [
    authenticated,
    address,
    takeFirstPage,
    cancelPendingPrefetch,
    clearCompensateTimer,
    loadMessages,
    resetSseTimingState,
  ]);

  // Dedicated per-mailbox SSE stream while drawer is open.
  useEffect(() => {
    if (!authenticated || !address || typeof EventSource === 'undefined') {
      mailboxSseConnectedRef.current = false;
      setMailboxSseConnected(false);
      return;
    }

    const expectedSessionGen = sessionGenRef.current;
    let closed = false;
    let disconnected = false;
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
          void loadMessages(true, { preservePagination: true });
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
      if (disconnected) {
        disconnected = false;
        void loadMessages(true, { invalidateCache: true, preservePagination: true });
      }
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
        const nextResult = upsertMailMessage(messagesRef.current, incoming);
        messagesRef.current = nextResult.items;
        setMessages((prev) => upsertMailMessage(prev, incoming).items);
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
      void loadMessages(true, { invalidateCache: true, preservePagination: true });
    };

    const onRevoked = () => {
      if (closed || !isSessionCurrent(expectedSessionGen)) return;
      handleSessionRevoked();
    };

    const connect = () => {
      if (closed || !isSessionCurrent(expectedSessionGen)) return;
      es?.close();
      needsRecalibrate = false;
      connectClockGen = calibrator.startPreConnect();
      const nextEs = new EventSource(api.getEventsUrl(address), { withCredentials: true });
      es = nextEs;
      nextEs.addEventListener('open', onOpen);
      nextEs.addEventListener('ready', onReady);
      nextEs.addEventListener('new_mail', onNewMail);
      nextEs.addEventListener('mailbox_changed', onMailboxChanged);
      nextEs.addEventListener('revoked', onRevoked);
      nextEs.onerror = () => {
        if (closed || es !== nextEs || !isSessionCurrent(expectedSessionGen)) return;
        disconnected = true;
        needsRecalibrate = true;
        calibrator.invalidate();
        mailboxSseConnectedRef.current = false;
        setMailboxSseConnected(false);
        mailCache.invalidateAddress(address);
        if (nextEs.readyState === EventSource.CLOSED) {
          window.clearTimeout(retryTimer);
          retryTimer = window.setTimeout(connect, 5000);
        }
      };
    };

    connect();

    const onOnline = () => {
      if (closed || !isSessionCurrent(expectedSessionGen) || address !== currentAddress.current) {
        return;
      }
      void loadMessages(true, { invalidateCache: true, preservePagination: true });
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
      if (!mailboxSseConnectedRef.current) {
        scheduleCompensateRefresh(address, true);
      } else if (!calibrator.hasStarted()) {
        calibrator.recalibrate();
      }
    };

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
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      es?.close();
      es = null;
    };
  }, [
    authenticated,
    address,
    cancelSseRenderRaf,
    handleSessionRevoked,
    isSessionCurrent,
    loadMessages,
    scheduleCompensateRefresh,
    scheduleIdlePrefetch,
  ]);

  // Fallback to global SSE (and AuthContext's 5s poll when global SSE is also down)
  // only while the per-mailbox SSE stream is disconnected.
  useEffect(() => {
    if (!authenticated || !address) return;
    const unsubscribe = subscribeMail((addresses) => {
      if (mailboxSseConnectedRef.current) return;
      if (!matchesMailboxAddress(addresses, address)) return;
      scheduleCompensateRefresh(address, addresses.length === 0);
    });
    return () => {
      unsubscribe();
    };
  }, [authenticated, address, subscribeMail, scheduleCompensateRefresh]);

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
        void loadMessages(true, { invalidateCache: true, preservePagination: true });
      }
    }, 5000);
    return () => {
      window.clearInterval(pollTimer);
    };
  }, [authenticated, address, sseConnected, mailboxSseConnected, isSessionCurrent, loadMessages]);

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
      messagesRef.current = messagesRef.current.map((m) =>
        maxKnownId <= 0 || m.id <= maxKnownId ? { ...m, unread: false } : m
      );
      setMessages((prev) =>
        prev.map((m) => (maxKnownId <= 0 || m.id <= maxKnownId ? { ...m, unread: false } : m))
      );
      for (const item of messagesRef.current) {
        if (maxKnownId <= 0 || item.id <= maxKnownId) {
          markedReadIdsRef.current.add(item.id);
        }
      }
      if (!isVaulted) refreshUnread();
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
      loadMoreRequest.current?.abort();
      loadMoreRequest.current = null;
      setLoadingMore(false);
      listEpochRef.current += 1;
      await api.clearMessages(snapshot.address, snapshot.maxMessageId);
      mailCache.invalidateAddress(snapshot.address);
      markedReadIdsRef.current.clear();
      if (!isSessionCurrent(expectedSessionGen) || snapshot.address !== currentAddress.current) {
        return;
      }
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
      setMessages((prev) => prev.filter((m) => m.id > snapshot.maxMessageId));
      setServerSnapshot({ maxMessageId: 0, totalCount: 0 });
      setNextCursor(null);
      setListLoaded(false);
      void loadMessages(false, { invalidateCache: true, preservePagination: false });
      if (!isVaulted) refreshUnread();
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
      markedReadIdsRef.current.delete(target.id);
      if (!isSessionCurrent(expectedSessionGen) || targetAddress !== currentAddress.current) return;
      if (listRequest.current) {
        listRequest.current.deletedIds.add(target.id);
      }
      loadMoreRequest.current?.abort();
      loadMoreRequest.current = null;
      setLoadingMore(false);
      messagesRef.current = messagesRef.current.filter((m) => m.id !== target.id);
      pendingSseRendersRef.current.delete(target.id);
      measuredSseOtpIdsRef.current.delete(target.id);
      otpButtonRefs.current.delete(target.id);
      setMessages((prev) => prev.filter((m) => m.id !== target.id));
      setServerSnapshot((prev) =>
        target.id <= prev.maxMessageId
          ? { ...prev, totalCount: Math.max(0, prev.totalCount - 1) }
          : prev
      );
      if (selectedIdRef.current === target.id) {
        handleBackToList();
      }
      setDeleteTarget(null);
      if (!isVaulted) refreshUnread();
      toast.success('已删除邮件');
    } catch (err) {
      if (isSessionCurrent(expectedSessionGen)) {
        toast.error(err instanceof Error ? err.message : '删除失败');
      }
    }
  };

  const canClear = listLoaded && serverSnapshot.totalCount > 0 && serverSnapshot.maxMessageId > 0;

  return (
    <>
      <Sheet open={Boolean(inboxTarget)} onOpenChange={(open) => !open && closeInbox()}>
        <SheetContent
          side="right"
          showCloseButton={false}
          onOpenAutoFocus={(e: Event) => e.preventDefault()}
          className="flex h-full w-full flex-col gap-0 p-0 sm:max-w-[920px] lg:max-w-[1040px] xl:max-w-[1120px]"
        >
          {/* Compact icon-safe header: stacked address + toolbar on mobile, single row on sm+ */}
          <SheetHeader
            className="flex shrink-0 flex-col gap-2 space-y-0 border-b px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-4 sm:py-3"
            style={{
              backgroundColor: 'var(--ds-surface-card)',
              borderColor: 'var(--ds-border-default)',
            }}
          >
            <div className="flex min-w-0 w-full items-center gap-1.5 sm:flex-1 sm:gap-2">
              <SheetTitle
                className="line-clamp-2 min-w-0 break-all text-sm font-medium leading-snug sm:truncate"
                style={{ fontFamily: 'var(--ds-font-prose)' }}
              >
                {address}
              </SheetTitle>
              {isVaulted ? (
                <StatusPill tone="gold" bordered>
                  自用
                </StatusPill>
              ) : null}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="shrink-0"
                    onClick={() => copyWithFeedback(address, '邮箱地址已复制')}
                    aria-label="复制邮箱地址"
                  >
                    <Copy className="size-3.5" strokeWidth={1.7} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>复制邮箱地址</TooltipContent>
              </Tooltip>
            </div>

            <div className="flex w-full shrink-0 items-center justify-between gap-2 sm:w-auto sm:justify-end sm:gap-1.5">
              <div className="flex items-center gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1 px-2 text-xs sm:size-8 sm:px-0"
                      onClick={handleMarkAllRead}
                      aria-label="全部已读"
                    >
                      <CheckCheck className="size-3.5 sm:size-4" strokeWidth={1.7} />
                      <span className="sm:hidden">全部已读</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>全部已读</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1 px-2 text-xs sm:size-8 sm:px-0"
                      onClick={() =>
                        void loadMessages(false, {
                          invalidateCache: true,
                          preservePagination: false,
                        })
                      }
                      aria-label="刷新"
                    >
                      <RefreshCw className="size-3.5 sm:size-4" strokeWidth={1.7} />
                      <span className="sm:hidden">刷新</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>刷新</TooltipContent>
                </Tooltip>
              </div>

              <div className="flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="hidden h-4 w-px sm:mx-0.5 sm:block"
                  style={{ backgroundColor: 'var(--ds-border-default)' }}
                />

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1 px-2 text-xs sm:size-8 sm:px-0"
                      style={
                        canClear
                          ? { color: 'var(--ds-status-danger-text)' }
                          : undefined
                      }
                      onClick={() => {
                        if (canClear) {
                          setClearSnapshot({
                            address,
                            maxMessageId: serverSnapshot.maxMessageId,
                            totalCount: serverSnapshot.totalCount,
                          });
                        }
                      }}
                      disabled={!canClear}
                      aria-label="清空邮件"
                    >
                      <Eraser className="size-3.5 sm:size-4" strokeWidth={1.7} />
                      <span className="sm:hidden">清空</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>清空邮件</TooltipContent>
                </Tooltip>

                <span
                  aria-hidden="true"
                  className="h-4 w-px sm:mx-0.5"
                  style={{ backgroundColor: 'var(--ds-border-default)' }}
                />

                <Tooltip>
                  <TooltipTrigger asChild>
                    <SheetClose asChild>
                      <Button type="button" variant="ghost" size="icon-sm" className="size-7 sm:size-8" aria-label="关闭">
                        <X className="size-4" strokeWidth={1.7} />
                      </Button>
                    </SheetClose>
                  </TooltipTrigger>
                  <TooltipContent>关闭</TooltipContent>
                </Tooltip>
              </div>
            </div>
          </SheetHeader>

          {/* Two-column reading layout on md+, stacked toggle on mobile */}
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[340px_minmax(0,1fr)] lg:grid-cols-[360px_minmax(0,1fr)] xl:grid-cols-[380px_minmax(0,1fr)]">
            <div
              className={`min-h-0 border-b md:border-r md:border-b-0 ${selectedId ? 'hidden md:block' : 'block'}`}
              style={{
                borderColor: 'var(--ds-border-default)',
                backgroundColor: 'var(--ds-surface-soft)',
              }}
            >
              <ScrollArea className="h-full">
                <div className="space-y-2 p-2.5 sm:p-3">
                  {loadingList && messages.length === 0 ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <div key={i} className="space-y-2 rounded-[var(--ds-radius-control)] border p-3">
                        <Skeleton className="h-4 w-4/5" />
                        <Skeleton className="h-3 w-3/5" />
                      </div>
                    ))
                  ) : messages.length === 0 ? (
                    <div
                      className="flex flex-col items-center justify-center gap-2 py-20 text-center text-xs"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      <MailOpen className="size-8 opacity-40" strokeWidth={1.7} />
                      {listError ? (
                        <p role="alert" style={{ color: 'var(--ds-status-danger-text)' }}>
                          {listError}
                        </p>
                      ) : (
                        <p>暂无归档邮件，新信到达会实时推送</p>
                      )}
                    </div>
                  ) : (
                    <>
                      {messages.map((msg) => {
                        const active = selectedId === msg.id;
                        return (
                          <div
                            key={msg.id}
                            data-active={active ? 'true' : 'false'}
                            data-unread={msg.unread ? 'true' : 'false'}
                            onMouseEnter={() => handleHoverStart(msg.id)}
                            onMouseLeave={handleHoverEnd}
                            className="inbox-mail-card relative rounded-[var(--ds-radius-control)] border p-2.5 sm:p-3"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                onClick={() => void loadDetail(msg.id)}
                                onFocus={() => handleHoverStart(msg.id)}
                                onBlur={handleHoverEnd}
                                className="h-auto min-w-0 flex-1 cursor-pointer flex-col items-start justify-start gap-1 whitespace-normal p-0 text-left after:absolute after:inset-0 after:z-0 after:rounded-[var(--ds-radius-control)] after:content-[''] hover:bg-transparent dark:hover:bg-transparent focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-[var(--ds-border-focus)]"
                              >
                                <span
                                  className={`line-clamp-2 w-full break-words text-[length:var(--ds-font-menu)] leading-snug ${msg.unread ? 'font-semibold' : 'font-medium'}`}
                                  style={{ color: 'var(--ds-text-primary)', overflowWrap: 'anywhere' }}
                                >
                                  {msg.subject}
                                </span>
                                <span
                                  className="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[length:var(--ds-font-xs)] font-normal leading-snug"
                                  style={{ color: 'var(--ds-text-muted)' }}
                                >
                                  <span className="min-w-0 flex-1 truncate">{msg.from}</span>
                                  <span className="shrink-0 tabular-nums">
                                    {formatShortTime(msg.received_at)}
                                  </span>
                                </span>
                              </Button>

                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    onClick={() => setDeleteTarget(msg)}
                                    aria-label="删除邮件"
                                    className="relative z-10 shrink-0 cursor-pointer opacity-60 hover:opacity-100"
                                  >
                                    <Trash2 className="size-3.5" strokeWidth={1.7} />
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent>删除邮件</TooltipContent>
                              </Tooltip>
                            </div>

                            {msg.otp ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                ref={(el: HTMLButtonElement | null) =>
                                  handleOtpButtonRef(msg.id, el)
                                }
                                data-otp-action="true"
                                className="relative z-10 mt-2 cursor-pointer tabular-nums"
                                style={{
                                  backgroundColor: 'var(--ds-status-success-bg)',
                                  borderColor: 'var(--ds-status-success-border)',
                                  color: 'var(--ds-status-success-text)',
                                }}
                                onClick={() => copyWithFeedback(msg.otp, `验证码 ${msg.otp} 已复制`)}
                              >
                                验证码 {msg.otp}
                                <Copy className="size-3" strokeWidth={1.7} />
                              </Button>
                            ) : null}
                          </div>
                        );
                      })}

                      {nextCursor ? (
                        <div className="pt-1">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="w-full"
                            disabled={loadingMore}
                            onClick={() => void loadMoreMessages()}
                          >
                            {loadingMore ? (
                              <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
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
              className={`min-h-0 flex-col ${selectedId ? 'flex' : 'hidden md:flex'}`}
              style={{ backgroundColor: 'var(--ds-surface-card)' }}
            >
              {!selectedId ? (
                messages.length > 0 ? (
                  <ScrollArea className="h-full">
                    <div className="flex flex-col gap-3 p-4 sm:p-5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <MailOpen
                            className="size-4 shrink-0"
                            strokeWidth={1.7}
                            style={{ color: 'var(--ds-text-muted)' }}
                          />
                          <p
                            className="text-sm font-semibold"
                            style={{ color: 'var(--ds-text-primary)' }}
                          >
                            从左侧选择一封邮件查看正文
                          </p>
                        </div>
                        <span
                          className="text-xs tabular-nums"
                          style={{ color: 'var(--ds-text-muted)' }}
                        >
                          当前列表摘要
                        </span>
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        <div
                          className="rounded-[var(--ds-radius-control)] border px-3 py-2"
                          style={{
                            backgroundColor: 'var(--ds-surface-soft)',
                            borderColor: 'var(--ds-border-default)',
                          }}
                        >
                          <p className="text-[length:var(--ds-font-xs)]" style={{ color: 'var(--ds-text-muted)' }}>
                            未读邮件
                          </p>
                          <p className="mt-0.5 text-base font-semibold tabular-nums" style={{ color: 'var(--ds-text-primary)' }}>
                            {messages.filter((m) => m.unread).length}
                          </p>
                        </div>
                        <div
                          className="rounded-[var(--ds-radius-control)] border px-3 py-2"
                          style={{
                            backgroundColor: 'var(--ds-surface-soft)',
                            borderColor: 'var(--ds-border-default)',
                          }}
                        >
                          <p className="text-[length:var(--ds-font-xs)]" style={{ color: 'var(--ds-text-muted)' }}>
                            已载入 / 总计
                          </p>
                          <p className="mt-0.5 text-base font-semibold tabular-nums" style={{ color: 'var(--ds-text-primary)' }}>
                            {messages.length} / {Math.max(serverSnapshot.totalCount, messages.length)}
                          </p>
                        </div>
                        <div
                          className="rounded-[var(--ds-radius-control)] border px-3 py-2"
                          style={{
                            backgroundColor: 'var(--ds-surface-soft)',
                            borderColor: 'var(--ds-border-default)',
                          }}
                        >
                          <p className="text-[length:var(--ds-font-xs)]" style={{ color: 'var(--ds-text-muted)' }}>
                            含验证码
                          </p>
                          <p className="mt-0.5 text-base font-semibold tabular-nums" style={{ color: 'var(--ds-text-primary)' }}>
                            {messages.filter((m) => Boolean(m.otp)).length}
                          </p>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <p
                          className="text-xs font-medium"
                          style={{ color: 'var(--ds-text-subtle)' }}
                        >
                          最近主题
                        </p>
                        <div
                          className="divide-y overflow-hidden rounded-[var(--ds-radius-inner)] border"
                          style={{
                            borderColor: 'var(--ds-border-default)',
                            backgroundColor: 'var(--ds-surface-card)',
                          }}
                        >
                          {messages.slice(0, 6).map((msg) => (
                            <Button
                              key={`summary-${msg.id}`}
                              type="button"
                              variant="ghost"
                              onClick={() => void loadDetail(msg.id)}
                              onMouseEnter={() => handleHoverStart(msg.id)}
                              onMouseLeave={handleHoverEnd}
                              onFocus={() => handleHoverStart(msg.id)}
                              onBlur={handleHoverEnd}
                              className="inbox-summary-row flex h-auto w-full cursor-pointer flex-col items-stretch justify-start gap-1 rounded-none px-3.5 py-2.5 text-left whitespace-normal"
                            >
                              <span className="flex w-full items-start justify-between gap-2">
                                <span
                                  className={`line-clamp-2 min-w-0 flex-1 break-words text-xs leading-snug ${msg.unread ? 'font-semibold' : 'font-medium'}`}
                                  style={{ color: 'var(--ds-text-primary)', overflowWrap: 'anywhere' }}
                                >
                                  {msg.subject}
                                </span>
                                <span className="flex shrink-0 items-center gap-1">
                                  {msg.unread ? (
                                    <StatusPill tone="blue" bordered>
                                      未读
                                    </StatusPill>
                                  ) : null}
                                  {msg.otp ? (
                                    <StatusPill tone="success" bordered>
                                      含验证码
                                    </StatusPill>
                                  ) : null}
                                </span>
                              </span>
                              <span
                                className="flex w-full items-center justify-between gap-2 text-[length:var(--ds-font-xs)] font-normal"
                                style={{ color: 'var(--ds-text-muted)' }}
                              >
                                <span className="min-w-0 flex-1 truncate">{msg.from}</span>
                                <span className="shrink-0 tabular-nums">
                                  {formatShortTime(msg.received_at)}
                                </span>
                              </span>
                            </Button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </ScrollArea>
                ) : (
                  <div
                    className="flex flex-1 flex-col items-center justify-center gap-2 text-xs"
                    style={{ color: 'var(--ds-text-muted)' }}
                  >
                    <MailOpen className="size-8 opacity-35" strokeWidth={1.7} />
                    <p>从左侧选择一封邮件查看正文</p>
                  </div>
                )
              ) : loadingDetail ? (
                <div className="space-y-3 p-4 sm:p-5">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="px-0 md:hidden"
                    onClick={handleBackToList}
                  >
                    <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                    返回列表
                  </Button>
                  <Skeleton className="h-5 w-2/3" />
                  <Skeleton className="h-3 w-1/2" />
                  <Skeleton className="mt-4 h-48 w-full" />
                </div>
              ) : detailError ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center sm:p-6">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="self-start px-0 md:hidden"
                    onClick={handleBackToList}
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
                    onClick={() => selectedId && void loadDetail(selectedId)}
                  >
                    重试
                  </Button>
                </div>
              ) : detail ? (
                <>
                  <div
                    className="shrink-0 space-y-2 border-b px-3.5 py-2.5 sm:px-5 sm:py-3.5"
                    style={{ borderColor: 'var(--ds-border-default)' }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="mb-1 px-0 md:hidden"
                          onClick={handleBackToList}
                        >
                          <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                          返回列表
                        </Button>
                        <h3
                          className="break-words text-[length:var(--ds-font-growth)] font-semibold leading-snug"
                          style={{ overflowWrap: 'anywhere' }}
                        >
                          {detail.subject}
                        </h3>
                        <p
                          className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs"
                          style={{
                            color: 'var(--ds-text-muted)',
                            fontFamily: 'var(--ds-font-prose)',
                          }}
                        >
                          <span className="break-all">{detail.from}</span>
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0 tabular-nums">{detail.received_at}</span>
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        {detail.otp ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="tabular-nums"
                            style={{
                              backgroundColor: 'var(--ds-status-success-bg)',
                              borderColor: 'var(--ds-status-success-border)',
                              color: 'var(--ds-status-success-text)',
                            }}
                            onClick={() => copyWithFeedback(detail.otp, `验证码 ${detail.otp} 已复制`)}
                          >
                            验证码：{detail.otp}
                            <Copy className="size-3" strokeWidth={1.7} />
                          </Button>
                        ) : null}
                      </div>

                      <JellyRadio
                        compact
                        ariaLabel="邮件视图模式"
                        value={viewMode}
                        onChange={(v: string | number) => setViewMode(v === 'text' ? 'text' : 'html')}
                        items={[
                          { value: 'html', label: '网页', ariaControls: 'mail-panel-html' },
                          { value: 'text', label: '纯文本', ariaControls: 'mail-panel-text' },
                        ]}
                      />
                    </div>

                    {detail.attachments?.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {detail.attachments.map((att, idx) => (
                          <span
                            key={`${att.filename}-${idx}`}
                            className="inline-flex max-w-full items-center gap-1 rounded-[var(--ds-radius-pill)] border px-2 py-0.5 text-[length:var(--ds-font-xs)] tabular-nums"
                            style={{
                              backgroundColor: 'var(--ds-surface-soft)',
                              borderColor: 'var(--ds-border-default)',
                              color: 'var(--ds-text-subtle)',
                            }}
                          >
                            <Paperclip className="size-3 shrink-0" strokeWidth={1.7} />
                            <span className="truncate">{att.filename}</span>
                            <span className="shrink-0">({formatBytes(att.size)})</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="relative min-h-0 flex-1">
                    <div
                      id="mail-panel-html"
                      hidden={viewMode !== 'html' || !html}
                      className="h-full w-full"
                      style={{ backgroundColor: '#ffffff' }}
                    >
                      <iframe
                        title="邮件 HTML 预览"
                        srcDoc={html}
                        sandbox="allow-popups allow-popups-to-escape-sandbox"
                        referrerPolicy="no-referrer"
                        className="h-full w-full border-0 bg-white"
                      />
                    </div>
                    <div
                      id="mail-panel-text"
                      hidden={viewMode === 'html' && Boolean(html)}
                      className="h-full"
                      style={{ backgroundColor: 'var(--ds-surface-card)' }}
                    >
                      <ScrollArea className="h-full">
                        <pre
                          className="whitespace-pre-wrap break-words p-3.5 text-sm leading-relaxed sm:p-5"
                          style={{
                            fontFamily: 'var(--ds-font-sans)',
                            color: 'var(--ds-text-primary)',
                            overflowWrap: 'anywhere',
                          }}
                        >
                          {detail.text || (htmlPending && viewMode === 'html' ? '正在加载网页…' : '(无纯文本正文)')}
                        </pre>
                      </ScrollArea>
                    </div>
                  </div>
                </>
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
