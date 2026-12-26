import { SlidingSegments } from '@/components/SlidingSegments';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Check, Copy as CopyIcon } from 'lucide';
import {
  ChevronDown,
  Copy,
  Download,
  KeyRound,
  Link2,
  Mail,
  MailOpen,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { InlineCopyButton } from '@/components/InlineCopyButton';
import MorphIcon from '@/components/MorphIcon';
import { BlurFade } from '@/components/ui/blur-fade';
import { BorderBeam } from '@/components/ui/border-beam';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SearchableSelect } from '@/design-system/patterns';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { accountDotStyle } from './accountDotStyle';
import './mail-layout.css';
import './aliases-r51.css';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { SyncStatusBadge } from '../components/MailBadges';
import { RotateCredentialDialog, type RotationTarget } from '../components/RotateCredentialDialog';
import { useAliasMailRefresh } from '../components/useAliasMailRefresh';
import { NoteModal } from '../components/NoteModal';
import { useAuthCore, useUnreadMap } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import {
  downloadTextFile,
  formatAccountDisplay,
  formatImapExportLine,
  formatLegacyDirectLink,
  formatShortTime,
  hasImapCredentials,
  hasLegacyDirectLink,
  copyText,
  isCustomAccount,
  resolveAbsoluteUrl,
} from '../lib/format';
import type { Account, AliasItem, MailListItem } from '../lib/types';

const PAGE_SIZE = 30;
const ALIASES_TABLE_ID = 'aliases-table-panel';

type QuickFilter = 'all' | 'unread' | 'custom' | 'icloud';

interface AliasRequest {
  accountId: number | null;
  query: string;
  page: number;
  debounce?: boolean;
}

type AliasResult =
  | { request: AliasRequest; data: Awaited<ReturnType<typeof api.listAliases>> }
  | { request: AliasRequest; error: string };

const EMPTY_ITEMS: AliasItem[] = [];

interface BatchProgress {
  label: string;
  completed: number;
  total: number;
}

export function AliasesPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const reducedMotion = usePrefersReducedMotion();
  const { openInbox, copyWithFeedback, refreshUnread, subscribeMail, inboxTarget, sessionGen } = useAuthCore();
  const unreadMap = useUnreadMap();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [request, setRequest] = useState<AliasRequest>({ accountId: null, query: '', page: 0 });
  const [result, setResult] = useState<AliasResult | null>(null);
  const { accountId: acctIdNum, query: activeQuery, page } = request;
  const current = result?.request === request ? result : null;
  const data = current && 'data' in current ? current.data : null;
  const loadError = current && 'error' in current ? current.error : null;
  const loading = !current;
  const items = data?.items ?? EMPTY_ITEMS;
  const total = data?.pagination.total ?? 0;
  const hasMore = data?.pagination.has_more ?? false;
  const [quickFilter, setQuickFilter] = useState<QuickFilter>(
    location.state?.quickFilter === 'unread' ? 'unread' : 'all'
  );
  const [queryInput, setQueryInput] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const [copyBusy, setBusy] = useState(false);
  // An issued delete can outlive the query and its progress display.
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<number> | null>(null);
  const busyBatch = copyBusy || deletingIds !== null;
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [vaultTarget, setVaultTarget] = useState<AliasItem | null>(null);
  const [labelTarget, setLabelTarget] = useState<AliasItem | null>(null);
  const [rotation, setRotation] = useState<RotationTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AliasItem | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const reqSeq = useRef(0);
  const [expandedAliasId, setExpandedAliasId] = useState<number | null>(null);
  const [latestPreview, setLatestPreview] = useState<MailListItem | null>(null);
  const [latestPreviewLoading, setLatestPreviewLoading] = useState(false);
  const [latestPreviewError, setLatestPreviewError] = useState<string | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);
  const previewAutoCloseRef = useRef<number | null>(null);
  const [copiedAction, setCopiedAction] = useState<string | null>(null);
  const copiedResetRef = useRef<number | null>(null);
  const [previewCopiedKey, setPreviewCopiedKey] = useState<string | null>(null);
  const previewCopiedResetRef = useRef<number | null>(null);

  const reloadRef = useRef<(() => Promise<void>) | null>(null);
  const [accountError, setAccountError] = useState('');
  const [accountRevision, setAccountRevision] = useState(0);
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    let active = true;
    void api.listAccounts().then((list) => {
      if (!active) return;
      setAccounts(list);
      setAccountError('');
    }).catch((err) => {
      if (active) setAccountError(err instanceof Error && err.message ? err.message : '主号列表加载失败');
    });
    const onFocus = () => setAccountRevision((n) => n + 1);
    window.addEventListener('focus', onFocus);
    return () => {
      active = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [sessionGen, accountRevision]);

  useAliasMailRefresh(items, async () => { await reloadRef.current?.(); });
  const reloadLatest = () => reloadRef.current?.();
  const refresh = () => {
    setAccountRevision((n) => n + 1);
    void refreshUnread();
    if (data) void reloadLatest();
    else setRequest({ accountId: acctIdNum, query: activeQuery, page });
  };

  // Each intent owns a distinct request, including A → B → A within the debounce window.
  useLayoutEffect(() => {
    let timer: number | undefined;
    const load = async (silent = false) => {
      const seq = ++reqSeq.current;
      try {
        setRefreshing(silent);
        const aliases = await api.listAliases({
          accountId: request.accountId,
          query: request.query,
          limit: PAGE_SIZE,
          offset: request.page * PAGE_SIZE,
        });
        if (seq !== reqSeq.current) return;
        setRefreshError('');
        if (request.page > 0 && aliases.items.length === 0) {
          const lastPage = Math.max(0, Math.ceil(aliases.pagination.total / PAGE_SIZE) - 1);
          setRequest((prev) => prev === request
            ? { ...request, page: Math.min(request.page - 1, lastPage), debounce: false }
            : prev);
          return;
        }
        setResult({ request, data: aliases });
      } catch (err) {
        if (seq !== reqSeq.current) return;
        const error = err instanceof Error && err.message ? err.message : '加载邮箱列表失败';
        setResult((prev) =>
          silent && prev?.request === request && 'data' in prev ? prev : { request, error }
        );
        if (silent) setRefreshError(error);
      } finally {
        if (seq === reqSeq.current) setRefreshing(false);
      }
    };

    const start = () => {
      // Same-condition mutation refreshes keep the committed page until the response arrives.
      reloadRef.current = () => load(true);
      void load();
    };
    if (request.debounce) timer = window.setTimeout(start, 200);
    else start();
    return () => {
      reqSeq.current++;
      window.clearTimeout(timer);
      reloadRef.current = null;
    };
  }, [request, sessionGen]);

  const changeQuery = (input: string) => {
    setQueryInput(input);
    const query = input.trim();
    if (query !== activeQuery) setRequest({ accountId: acctIdNum, query, page: 0, debounce: true });
  };

  const applyQueryNow = () => {
    if (!data || page !== 0) setRequest({ accountId: acctIdNum, query: activeQuery, page: 0 });
  };

  const clearQuery = () => {
    setQueryInput('');
    setRequest({ accountId: acctIdNum, query: '', page: 0 });
  };

  const accountMap = useMemo(() => {
    const m = new Map<number, Account>();
    for (const a of accounts) m.set(a.id, a);
    return m;
  }, [accounts]);

  const isAliasCustom = useCallback(
    (item: AliasItem) => {
      const acct = accountMap.get(item.account_id);
      if (acct) return isCustomAccount(acct);
      return Boolean(item.account_email?.startsWith('custom@'));
    },
    [accountMap]
  );

  const globalUnread = useMemo(() => quickFilter === 'unread'
    ? Object.entries(unreadMap).filter(([, entry]) => entry.unread > 0)
    : [], [quickFilter, unreadMap]);

  const unreadPageCount = useMemo(
    () =>
      items.reduce(
        (count, item) => count + ((unreadMap[item.address.toLowerCase()]?.unread || 0) > 0 ? 1 : 0),
        0
      ),
    [items, unreadMap]
  );

  const visibleItems = useMemo(() => {
    if (quickFilter === 'all') return items;
    if (quickFilter === 'unread') {
      return items.filter((item) => (unreadMap[item.address.toLowerCase()]?.unread || 0) > 0);
    }
    if (quickFilter === 'custom') {
      return items.filter((item) => isAliasCustom(item));
    }
    return items.filter((item) => !isAliasCustom(item));
  }, [items, quickFilter, unreadMap, isAliasCustom]);

  useLayoutEffect(() => {
    const valid = new Set(visibleItems.map((x) => x.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<number>();
      prev.forEach((id) => {
        if (valid.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [visibleItems]);

  // Only current-page actions depend on quick-filter membership. Selected targets are snapshots.
  const visibleKey = visibleItems.map((item) => item.id).join(',');
  const view = useMemo(() => ({ request, quickFilter, visibleKey }), [request, quickFilter, visibleKey]);
  const latestView = useRef<typeof view | null>(null);
  useLayoutEffect(() => {
    setBusy(false);
    setBatchProgress(null);
  }, [request]);
  useLayoutEffect(() => {
    latestView.current = view;
    setBatchDeleteOpen(false);
    return () => { latestView.current = null; };
  }, [view]);
  const ready = data !== null;
  const isCurrent = useCallback(() => ready && latestView.current?.request === request, [ready, request]);
  const isCurrentPage = useCallback(() => ready && latestView.current === view, [ready, view]);
  const setBusyBatch = useCallback((busy: boolean) => {
    if (isCurrent()) setBusy(busy);
  }, [isCurrent]);

  const isVisible = useCallback(
    (target: AliasItem) =>
      visibleItems.some((item) => item.id === target.id && item.address === target.address),
    [visibleItems]
  );

  useLayoutEffect(() => {
    if (deleteTarget && !isVisible(deleteTarget)) setDeleteTarget(null);
    if (vaultTarget && !isVisible(vaultTarget)) setVaultTarget(null);
    if (labelTarget && !isVisible(labelTarget)) setLabelTarget(null);
  }, [isVisible, deleteTarget, vaultTarget, labelTarget]);

  const selectedVisibleItems = useMemo(
    () => visibleItems.filter((x) => selectedIds.has(x.id)),
    [visibleItems, selectedIds]
  );

  const selectedVisibleIds = useMemo(
    () => selectedVisibleItems.map((x) => x.id),
    [selectedVisibleItems]
  );

  const visibleImapCount = useMemo(
    () => visibleItems.filter(hasImapCredentials).length,
    [visibleItems]
  );

  const selectedImapEligible = useMemo(
    () => selectedVisibleItems.filter(hasImapCredentials),
    [selectedVisibleItems]
  );
  const selectedImapText = useCallback(
    async () => isCurrent() ? selectedImapEligible.map(formatImapExportLine).join('\n') : null,
    [isCurrent, selectedImapEligible]
  );

  useEffect(() => {
    if (batchDeleteOpen && selectedVisibleIds.length === 0) {
      setBatchDeleteOpen(false);
    }
  }, [batchDeleteOpen, selectedVisibleIds.length]);

  const allSelected = visibleItems.length > 0 && selectedVisibleIds.length === visibleItems.length;
  const someSelected =
    selectedVisibleIds.length > 0 && selectedVisibleIds.length < visibleItems.length;
  const toggleAll = (checked: boolean) => {
    if (busyBatch) return;
    setSelectedIds(checked ? new Set(visibleItems.map((x) => x.id)) : new Set());
  };
  const toggleOne = (id: number, checked: boolean) => {
    if (busyBatch) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const clearCopyFeedback = useCallback(() => {
    setCopiedAction(null);
    if (copiedResetRef.current !== null) {
      window.clearTimeout(copiedResetRef.current);
      copiedResetRef.current = null;
    }
  }, []);

  const setCopyIndicator = useCallback((key: string) => {
    if (copiedResetRef.current !== null) window.clearTimeout(copiedResetRef.current);
    setCopiedAction(key);
    copiedResetRef.current = window.setTimeout(() => {
      setCopiedAction((current) => (current === key ? null : current));
      copiedResetRef.current = null;
    }, 1600);
  }, []);

  const copyWithCheck = useCallback(
    async (address: string, key: string) => {
      clearCopyFeedback();
      const ok = await copyText(address);
      if (!ok) {
        toast.error('复制失败，请手动复制');
        return false;
      }
      setCopyIndicator(key);
      return true;
    },
    [clearCopyFeedback, setCopyIndicator]
  );

  const clearPreviewCopyFeedback = useCallback(() => {
    setPreviewCopiedKey(null);
    if (previewCopiedResetRef.current !== null) {
      window.clearTimeout(previewCopiedResetRef.current);
      previewCopiedResetRef.current = null;
    }
  }, []);

  const copyPreviewWithCheck = useCallback(
    async (text: string, key: string) => {
      clearPreviewCopyFeedback();
      const ok = await copyText(text);
      if (!ok) {
        toast.error('复制失败，请手动复制');
        return false;
      }
      setPreviewCopiedKey(key);
      previewCopiedResetRef.current = window.setTimeout(() => {
        setPreviewCopiedKey((current) => (current === key ? null : current));
        previewCopiedResetRef.current = null;
      }, 1600);
      return true;
    },
    [clearPreviewCopyFeedback]
  );

  const closeLatestPreview = useCallback(() => {
    previewSeqRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    if (previewAutoCloseRef.current !== null) {
      window.clearTimeout(previewAutoCloseRef.current);
      previewAutoCloseRef.current = null;
    }
    setExpandedAliasId(null);
    setLatestPreview(null);
    setLatestPreviewError(null);
    setLatestPreviewLoading(false);
    clearPreviewCopyFeedback();
  }, [clearPreviewCopyFeedback]);

  const pausePreview = () => {
    if (previewAutoCloseRef.current !== null) window.clearTimeout(previewAutoCloseRef.current);
    previewAutoCloseRef.current = null;
  };

  const resumePreview = useCallback((id: number) => {
    const row = document.getElementById(`latest-preview-${id}`);
    if (!row || row.matches(':hover, :focus-within')) return;
    if (previewAutoCloseRef.current !== null) window.clearTimeout(previewAutoCloseRef.current);
    previewAutoCloseRef.current = window.setTimeout(closeLatestPreview, 8000);
  }, [closeLatestPreview]);

  const toggleLatestPreview = useCallback(
    async (item: AliasItem, retry = false) => {
      if (!retry && expandedAliasId === item.id) {
        closeLatestPreview();
        return;
      }

      previewAbortRef.current?.abort();
      clearPreviewCopyFeedback();
      if (previewAutoCloseRef.current !== null) {
        window.clearTimeout(previewAutoCloseRef.current);
        previewAutoCloseRef.current = null;
      }
      const controller = new AbortController();
      previewAbortRef.current = controller;
      const seq = ++previewSeqRef.current;
      setExpandedAliasId(item.id);
      setLatestPreview(null);
      setLatestPreviewError(null);
      setLatestPreviewLoading(true);

      try {
        const response = await api.listMessages(item.address, { limit: 1, signal: controller.signal });
        if (controller.signal.aborted || seq !== previewSeqRef.current) return;
        if (response.address.trim().toLowerCase() !== item.address.trim().toLowerCase()) {
          setLatestPreviewError('来信地址不匹配，已隐藏预览');
          return;
        }
        setLatestPreview(response.messages?.[0] || null);
        resumePreview(item.id);
      } catch (err) {
        if (controller.signal.aborted || seq !== previewSeqRef.current) return;
        setLatestPreviewError(err instanceof Error ? err.message : '加载最新来信失败');
      } finally {
        if (!controller.signal.aborted && seq === previewSeqRef.current) {
          setLatestPreviewLoading(false);
        }
      }
    },
    [clearPreviewCopyFeedback, closeLatestPreview, expandedAliasId, resumePreview]
  );

  useEffect(() => {
    closeLatestPreview();
  }, [request, closeLatestPreview, quickFilter]);

  useEffect(() => {
    if (expandedAliasId !== null && !visibleItems.some((item) => item.id === expandedAliasId)) {
      closeLatestPreview();
    }
  }, [closeLatestPreview, expandedAliasId, visibleItems]);

  useEffect(() => {
    if (expandedAliasId === null) return undefined;
    const expandedAddress = items.find((item) => item.id === expandedAliasId)?.address.trim().toLowerCase();
    return subscribeMail((addresses) => {
      if (
        addresses.length > 0 &&
        expandedAddress &&
        addresses.some((address) => {
          const normalized = address.trim().toLowerCase();
          return normalized.length > 0 && normalized === expandedAddress;
        })
      ) {
        closeLatestPreview();
      }
    });
  }, [closeLatestPreview, expandedAliasId, items, subscribeMail]);

  useEffect(
    () => () => {
      previewAbortRef.current?.abort();
      if (previewAutoCloseRef.current !== null) window.clearTimeout(previewAutoCloseRef.current);
      if (copiedResetRef.current !== null) window.clearTimeout(copiedResetRef.current);
      if (previewCopiedResetRef.current !== null) window.clearTimeout(previewCopiedResetRef.current);
    },
    []
  );

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLTableRowElement>, item: AliasItem) => {
    if (inboxTarget || deletingIds?.has(item.id)) return;
    const target = event.target as HTMLElement;
    if (
      event.nativeEvent.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey
    ) {
      return;
    }
    if (
      target.closest(
        'button, input, textarea, select, a, [role="button"], [role="menuitem"], [role="dialog"], [aria-haspopup], [data-radix-popper-content-wrapper], [contenteditable="true"]'
      )
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === 'arrowdown' || key === 'arrowup') {
      event.preventDefault();
      const currentIndex = visibleItems.findIndex((entry) => entry.id === item.id);
      const nextIndex = Math.max(
        0,
        Math.min(visibleItems.length - 1, currentIndex + (key === 'arrowdown' ? 1 : -1))
      );
      const nextId = visibleItems[nextIndex]?.id;
      if (nextId !== undefined) {
        document.querySelector<HTMLElement>(`[data-alias-row="${nextId}"]`)?.focus();
      }
      return;
    }
    if (key === 'enter') {
      event.preventDefault();
      openInbox(item.address, false);
      return;
    }
    if (key === 'c') {
      event.preventDefault();
      void copyWithCheck(item.address, `address-icon:${item.id}`);
      return;
    }
    if (key === 'o') {
      event.preventDefault();
      void toggleLatestPreview(item);
    }
  };

  const handleCopyOtp = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      if (!isCurrentPage()) return;
      const shortOtpUrl = link.short_code ? link.short_otp_url : '';
      const otpUrl = shortOtpUrl || resolveAbsoluteUrl(item.otp_url_path);
      if (!otpUrl) {
        toast.error('未获取到取码链接');
        return;
      }
      await copyWithFeedback(`${item.address}----${otpUrl}`, '已复制取码短链');
    } catch (err) {
      if (isCurrentPage()) toast.error(err instanceof Error ? err.message : '获取取码链接失败');
    }
  };

  const handleCopyView = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      if (isCurrentPage()) await copyWithFeedback(link.short_view_url, '已复制查看链接');
    } catch (err) {
      if (isCurrentPage()) toast.error(err instanceof Error ? err.message : '获取查看链接失败');
    }
  };

  const handleCopyImap = async (item: AliasItem) => {
    if (!hasImapCredentials(item)) return;
    await copyWithFeedback(formatImapExportLine(item), '已复制 IMAP 凭证');
  };

  const handleBatchCopy = useCallback(async (
    kind: 'otp' | 'view',
    scope: 'selected' | 'visible' | 'all',
    exportFile = false
  ): Promise<string | null> => {
    const inScope = scope === 'visible' ? isCurrentPage : isCurrent;
    if (deletingIds || !inScope()) return null;
    const picked = scope === 'selected' ? selectedVisibleItems : scope === 'visible' ? visibleItems : null;
    const ownsBusy = exportFile || scope !== 'selected';
    if (ownsBusy) setBusyBatch(true);
    try {
      const targets =
        picked || (await api.listAllAliases({ accountId: acctIdNum, query: activeQuery }));
      if (!inScope()) return null;
      if (targets.length === 0) {
        toast.info(
          scope === 'visible' ? '当前页筛选结果为空，没有可导出的邮箱' : '当前没有可导出的邮箱'
        );
        return null;
      }
      const label = exportFile
        ? '正在导出 TXT'
        : kind === 'otp'
          ? '正在批量复制取码'
          : '正在批量复制查看链接';
      setBatchProgress({ label, completed: 0, total: targets.length });
      const lines: string[] = [];
      let skippedVaultCount = 0;
      for (let i = 0; i < targets.length; i += 200) {
        const chunkItems = targets.slice(i, i + 200);
        const res = await api.batchShortLinks(chunkItems.map((x) => x.address));
        if (!inScope()) return null;
        const skippedSet = new Set(
          (res.skipped_vault_addresses || []).map((a) => a.toLowerCase())
        );
        for (const item of chunkItems) {
          const addrKey = item.address.toLowerCase();
          if (skippedSet.has(addrKey)) {
            skippedVaultCount += 1;
            continue;
          }
          const entry = res.items[addrKey];
          if (kind === 'otp') {
            if (entry?.short_otp_url) {
              lines.push(`${entry.address || item.address}----${entry.short_otp_url}`);
            } else if (!entry && item.enabled) {
              const fallback = resolveAbsoluteUrl(item.otp_url_path);
              if (fallback) lines.push(`${item.address}----${fallback}`);
            }
          } else if (entry?.short_view_url) {
            lines.push(entry.short_view_url);
          }
        }
        setBatchProgress({
          label,
          completed: Math.min(i + chunkItems.length, targets.length),
          total: targets.length,
        });
      }
      const skippedNote =
        skippedVaultCount > 0 ? `（已跳过 ${skippedVaultCount} 个自用隔离邮箱）` : '';
      if (lines.length === 0) {
        if (skippedVaultCount > 0) {
          toast.info(`所选 ${skippedVaultCount} 个邮箱均为自用隔离邮箱，已跳过导出`);
        } else {
          toast.info('未获取到可用短链');
        }
        return null;
      }
      if (exportFile) {
        downloadTextFile(
          `yuond-mail-${kind}-${new Date().toISOString().slice(0, 10)}.txt`,
          lines.join('\n')
        );
        toast.success(`已导出 ${lines.length} 条${skippedNote}`);
      } else if (scope === 'selected') {
        if (lines.length < targets.length) {
          toast.info(`已获取 ${lines.length} 条短链${skippedNote}`);
        }
        return lines.join('\n');
      } else {
        await copyWithFeedback(lines.join('\n'), `已复制 ${lines.length} 条${skippedNote}`);
      }
    } catch (err) {
      if (inScope()) toast.error(err instanceof Error ? err.message : '批量获取短链失败');
    } finally {
      if (ownsBusy) setBusyBatch(false);
      if (isCurrent()) setBatchProgress(null);
    }
    return null;
  }, [acctIdNum, activeQuery, copyWithFeedback, deletingIds, isCurrent, isCurrentPage, selectedVisibleItems, setBusyBatch, visibleItems]);

  const selectedOtpText = useCallback(() => handleBatchCopy('otp', 'selected'), [handleBatchCopy]);
  const selectedViewText = useCallback(() => handleBatchCopy('view', 'selected'), [handleBatchCopy]);

  const handleBatchImap = async (scope: 'visible' | 'all') => {
    const inScope = scope === 'visible' ? isCurrentPage : isCurrent;
    if (deletingIds || !inScope()) return;
    setBusyBatch(true);
    try {
      const targets =
        scope === 'visible'
          ? visibleItems
          : await api.listAllAliases({ accountId: acctIdNum, query: activeQuery });
      if (!inScope()) return;
      const eligible = targets.filter(hasImapCredentials);
      if (eligible.length === 0) {
        toast.info(
          scope === 'visible'
            ? '当前页筛选结果没有完整 IMAP 凭证'
            : '当前没有可导出的 IMAP 凭证'
        );
        return;
      }
      await copyWithFeedback(
        eligible.map(formatImapExportLine).join('\n'),
        `已复制 ${eligible.length} 条 IMAP 凭证`
      );
    } catch (err) {
      if (inScope()) toast.error(err instanceof Error ? err.message : '批量复制 IMAP 失败');
    } finally {
      setBusyBatch(false);
    }
  };

  const removeAliases = (ids: Set<number>) => {
    if (!ids.size) return;
    setResult((prev) => {
      if (!prev || !('data' in prev)) return prev;
      const remaining = prev.data.items.filter((item) => !ids.has(item.id));
      if (remaining.length === prev.data.items.length) return prev;
      const removed = prev.data.items.length - remaining.length;
      const pagination = prev.data.pagination;
      return {
        ...prev,
        data: {
          items: remaining,
          pagination: { ...pagination, total: Math.max(0, pagination.total - removed) },
        },
      };
    });
  };

  const handleBatchDelete = async () => {
    const targets = selectedVisibleIds;
    if (!isCurrent() || targets.length === 0 || busyBatch) {
      setBatchDeleteOpen(false);
      toast.info('当前筛选下已无待删除的选中邮箱');
      return;
    }
    setDeletingIds(new Set(targets));
    setBatchDeleteOpen(false);
    const progress = { label: '正在批量删除', total: targets.length };
    setBatchProgress({ ...progress, completed: 0 });
    const deleted = new Set<number>();
    try {
      for (const [index, id] of targets.entries()) {
        if (!isCurrent()) break;
        try {
          await api.deleteAlias(id);
          deleted.add(id);
        } catch {
          // Report failed and unsubmitted targets together below.
        }
        if (isCurrent()) {
          setBatchProgress({ ...progress, completed: index + 1 });
        }
      }
    } finally {
      removeAliases(deleted);
      setDeletingIds(null);
      if (isCurrent()) {
        setBatchProgress(null);
        setSelectedIds(new Set());
      }
    }
    const failCount = targets.length - deleted.size;
    if (failCount > 0) {
      toast.warning(`已删除 ${deleted.size} 个，跳过/失败 ${failCount} 个`);
    } else {
      toast.success(`已删除 ${deleted.size} 个隐私邮箱`);
    }
    refreshUnread();
    reloadLatest();
  };

  const handleDeleteOne = async () => {
    if (!deleteTarget || deletingIds?.has(deleteTarget.id) || !isCurrent() || !isVisible(deleteTarget)) return;
    try {
      await api.deleteAlias(deleteTarget.id);
      removeAliases(new Set([deleteTarget.id]));
      toast.success('已删除隐私邮箱');
      setDeleteTarget(null);
      refreshUnread();
      reloadLatest();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleVaultAdd = async (note: string) => {
    if (!vaultTarget || !isCurrent() || !isVisible(vaultTarget)) return;
    const movedItem = vaultTarget;
    await api.addToVault(movedItem.address, note);
    if (expandedAliasId === movedItem.id) closeLatestPreview();
    removeAliases(new Set([movedItem.id]));
    toast.success('已移入自用收藏');
    setVaultTarget((current) => current === vaultTarget ? null : current);
    refreshUnread();
    reloadLatest();
  };

  const handleLabelSave = async (label: string) => {
    if (!labelTarget || !isCurrent() || !isVisible(labelTarget)) return;
    await api.patchAlias(labelTarget.id, { label });
    toast.success('邮箱标签已更新');
    setLabelTarget((current) => current === labelTarget ? null : current);
    reloadLatest();
  };

  const handleToggleEnabled = async (item: AliasItem) => {
    try {
      await api.patchAlias(item.id, { enabled: !item.enabled });
      toast.success(item.enabled ? '已停用' : '已启用');
      reloadLatest();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleRotate = ({ id, address }: AliasItem, mode: RotationTarget['mode']) => {
    setRotation({ id, address, mode });
  };

  const filterItems = useMemo(
    () => [
      { value: 'all', label: '全部主号' },
      ...(acctIdNum !== null && !accountMap.has(acctIdNum)
        ? [{ value: String(acctIdNum), label: `主号 #${acctIdNum}` }]
        : []),
      ...accounts.map((a) => ({ value: String(a.id), label: formatAccountDisplay(a) })),
    ],
    [accounts, accountMap, acctIdNum]
  );

  const batchPct =
    batchProgress && batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  const quickOptions = [
    { id: 'all', label: '本页全部' },
    { id: 'unread', label: data ? `有未读 ${unreadPageCount} 个` : '有未读' },
    { id: 'custom', label: '自建域名' },
    { id: 'icloud', label: 'iCloud' },
  ] as const;
  const handleQuickKey = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = quickOptions.length;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': next = (index + 1) % count; break;
      case 'ArrowLeft':
      case 'ArrowUp': next = (index + count - 1) % count; break;
      case 'Home': next = 0; break;
      case 'End': next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    setQuickFilter(quickOptions[next].id);
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  };

  const hasPageItems = items.length > 0;
  const rangeStart = hasPageItems ? page * PAGE_SIZE + 1 : 0;
  const rangeEnd = hasPageItems ? page * PAGE_SIZE + items.length : 0;
  const hasExactTotal = total >= rangeEnd && (!hasMore || total > rangeEnd);

  return (
    <>
      <PageTopbar
        title={<span className="aliases-page-title">全部<span className="hidden sm:inline">隐私</span>邮箱</span>}
        badge={data && <span className="op-count-badge hidden sm:inline-flex">{total}</span>}
        flush
        actions={
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="op-topbar-btn aliases-refresh"
              onClick={refresh}
              disabled={refreshing}
              aria-label="刷新列表"
            >
              <RefreshCw className={`size-3.5 ${loading || refreshing ? 'animate-spin' : ''}`} strokeWidth={1.7} />
              <span className="hidden sm:inline">刷新</span>
            </Button>

            <Button
              type="button"
              size="sm"
              className="op-topbar-btn aliases-create"
              aria-label="新建邮箱"
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="size-3.5" strokeWidth={1.7} />
              <span className="hidden sm:inline">新建邮箱</span>
              <span className="hidden min-[410px]:inline sm:hidden">新建</span>
            </Button>

            <DropdownMenu key={data ? 'ready' : 'pending'}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className="op-topbar-btn w-[30px]"
                  aria-label="批量导出与更多操作"
                  disabled={!data || busyBatch}
                >
                  <MoreHorizontal className="size-4" strokeWidth={1.7} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={quickFilter !== 'all' ? 'w-72' : 'w-44'}>
                {quickFilter !== 'all' ? (
                  <>
                    <DropdownMenuLabel className="tabular-nums">
                      当前页筛选可见（{visibleItems.length} 条）
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      disabled={visibleItems.length === 0}
                      onClick={() => handleBatchCopy('otp', 'visible', false)}
                    >
                      <Copy className="size-3.5" strokeWidth={1.7} />
                      当前页筛选取码 ({visibleItems.length})
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={visibleImapCount === 0}
                      onClick={() => handleBatchImap('visible')}
                    >
                      <KeyRound className="size-3.5" strokeWidth={1.7} />
                      当前页筛选 IMAP ({visibleImapCount})
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={visibleItems.length === 0}
                      onClick={() => handleBatchCopy('view', 'visible', false)}
                    >
                      <Link2 className="size-3.5" strokeWidth={1.7} />
                      当前页筛选查看链接 ({visibleItems.length})
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={visibleItems.length === 0}
                      onClick={() => handleBatchCopy('otp', 'visible', true)}
                    >
                      <Download className="size-3.5" strokeWidth={1.7} />
                      导出当前页筛选 TXT ({visibleItems.length})
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="tabular-nums">
                      {hasExactTotal
                        ? `跨页全量（共 ${total} 条 · 不含快捷筛选）`
                        : '跨页全量（不含快捷筛选）'}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onClick={() => handleBatchCopy('otp', 'all', false)}>
                      <Copy className="size-3.5" strokeWidth={1.7} />
                      跨页全部取码（不含当前页快捷筛选）
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleBatchImap('all')}>
                      <KeyRound className="size-3.5" strokeWidth={1.7} />
                      跨页全部 IMAP（不含当前页快捷筛选）
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleBatchCopy('view', 'all', false)}>
                      <Link2 className="size-3.5" strokeWidth={1.7} />
                      跨页全部查看链接（不含当前页快捷筛选）
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleBatchCopy('otp', 'all', true)}>
                      <Download className="size-3.5" strokeWidth={1.7} />
                      导出跨页全部 TXT（不含当前页快捷筛选）
                    </DropdownMenuItem>
                  </>
                ) : (
                  <>
                    <DropdownMenuItem onClick={() => handleBatchCopy('otp', 'all', false)}>
                      <Copy className="size-3.5" strokeWidth={1.7} />
                      全部取码
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleBatchImap('all')}>
                      <KeyRound className="size-3.5" strokeWidth={1.7} />
                      全部 IMAP
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => handleBatchCopy('view', 'all', false)}>
                      <Link2 className="size-3.5" strokeWidth={1.7} />
                      全部查看链接
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => handleBatchCopy('otp', 'all', true)}>
                      <Download className="size-3.5" strokeWidth={1.7} />
                      导出 TXT
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />

      <BlurFade duration={0.15} offset={0} blur="0px" className="mail-page aliases-page aliases-flush-page">
        {/* Seamless Full-Bleed Toolbar Strip */}
        <div className="op-toolbar-strip space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <form
              className="mail-search min-w-[200px] flex-1 sm:max-w-[340px]"
              onSubmit={(e) => {
                e.preventDefault();
                applyQueryNow();
              }}
            >
              <Search className="mail-search-icon" strokeWidth={1.7} />
              <Input
                value={queryInput}
                onChange={(e) => changeQuery(e.target.value)}
                placeholder="搜索邮箱…"
                aria-label="搜索邮箱地址、邮箱标签或主号"
                className="mail-search-input"
              />
              {queryInput ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="mail-search-clear"
                  onClick={clearQuery}
                  aria-label="清空搜索"
                >
                  <X className="size-3.5" strokeWidth={1.7} />
                </Button>
              ) : null}
            </form>

            {accounts.length > 0 || acctIdNum !== null ? (
              <SearchableSelect
                className="mail-filter-select aliases-toolbar-select"
                options={filterItems}
                label="按主号筛选邮箱"
                value={acctIdNum === null ? 'all' : String(acctIdNum)}
                onValueChange={(val: string) => {
                  const accountId = val === 'all' ? null : Number(val);
                  setRequest({ accountId, query: activeQuery, page: 0 });
                }}
                placeholder="筛选主号…"
              />
            ) : null}

            <SlidingSegments
              selection={quickFilter}
              className="op-seg-tabs max-w-full overflow-x-auto"
              role="radiogroup"
              aria-label="当前页快速筛选"
              title="对当前页数据快速筛选"
            >
              {quickOptions.map((tab, index) => (
                <button
                  key={tab.id}
                  type="button"
                  role="radio"
                  aria-checked={quickFilter === tab.id}
                  aria-controls={ALIASES_TABLE_ID}
                  tabIndex={quickFilter === tab.id ? 0 : -1}
                  onKeyDown={(event) => handleQuickKey(event, index)}
                  data-active={quickFilter === tab.id ? 'true' : undefined}
                  className="op-seg-tab tabular-nums"
                  onClick={() => setQuickFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </SlidingSegments>

            <div className="ml-auto hidden w-[176px] shrink-0 items-center justify-end gap-2 text-[11.5px] whitespace-nowrap text-[var(--op-text-3)] xl:flex">
              {quickFilter !== 'all' ? (
                <>
                  <span className="tabular-nums" hidden={!data}>
                    当前页筛选：{visibleItems.length} / {items.length} 条
                  </span>
                  <button
                    type="button"
                    className="font-medium text-[var(--op-text-1)] hover:underline"
                    onClick={() => setQuickFilter('all')}
                  >
                    重置
                  </button>
                </>
              ) : (
                <span>仅外部邮箱 · 未读数实时更新</span>
              )}
            </div>
            <div className="aliases-filter-shortcuts hidden shrink-0 items-center gap-2 text-[12px] whitespace-nowrap text-[var(--op-text-3)]">
              <span>↑↓ 导航</span>
              <span>Enter 读信</span>
              <span>C 复制</span>
              <span>O 预览</span>
              <span className="hidden">Ctrl/Cmd K 快捷导航</span>
            </div>
          </div>

          {quickFilter === 'unread' && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--op-text-2)]">
              <span>全部主号跨页未读 · {globalUnread.reduce((sum, [, entry]) => sum + entry.unread, 0)} 封 · {globalUnread.length} 个邮箱</span>
              {globalUnread.length > 0 && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm">选择未读邮箱读信<ChevronDown className="size-3.5" /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="max-h-[min(50dvh,var(--radix-dropdown-menu-content-available-height))] w-80 max-w-[90vw] overflow-y-auto">
                    {globalUnread.map(([address, entry]) => (
                      <DropdownMenuItem key={address} onSelect={() => openInbox(address, false)}>
                        <span className="min-w-0 flex-1 break-all">{address}</span>
                        <span className="shrink-0">{entry.unread} 封</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              <span>下表仅筛选本页，翻页后继续筛选</span>
            </div>
          )}
          {(accountError || (data && refreshError)) && (
            <div role="alert" className="flex flex-wrap items-center gap-2 break-all text-xs">
              {accountError && <span>主号更新失败 · {accountError}</span>}
              {data && refreshError && <span>邮箱更新失败，当前显示上次结果 · {refreshError}</span>}
              <Button variant="outline" size="xs" onClick={refresh} disabled={refreshing}>重试</Button>
            </div>
          )}
          {data && batchProgress ? (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between gap-2 text-[11.5px] tabular-nums">
                <span className="text-[var(--op-text-2)]">
                  {batchProgress.label} {batchProgress.completed} / {batchProgress.total}
                </span>
                <span className="font-semibold text-[var(--op-text-1)]">{batchPct}%</span>
              </div>
              <Progress className="h-[5px]" value={batchPct} aria-label={batchProgress.label} />
            </div>
          ) : null}
        </div>

        {/* Inline Batch Action Bar Seamlessly Attached Below Filter Strip */}
        {selectedVisibleIds.length > 0 ? (
          <div className="mail-batch-bar" role="region" aria-label="批量操作">
            <div className="mail-batch-bar__left">
              <span className="mail-batch-bar__info">已选 {selectedVisibleIds.length} 个</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setSelectedIds(new Set())}
                disabled={busyBatch}
              >
                取消选择
              </Button>
            </div>
            <div className="mail-batch-bar__actions" key={selectedVisibleIds.join(',')}>
              <InlineCopyButton
                variant="outline"
                className="tabular-nums"
                resolveValue={selectedOtpText}
                onBusyChange={setBusyBatch}
                label={`复制勾选取码 (${selectedVisibleIds.length})`}
                text={`勾选取码 (${selectedVisibleIds.length})`}
                disabled={busyBatch}
              />
              {selectedImapEligible.length > 0 ? (
                <InlineCopyButton
                  variant="outline"
                  className="tabular-nums"
                  resolveValue={selectedImapText}
                  onBusyChange={setBusyBatch}
                  label={`复制勾选 IMAP 凭证 (${selectedImapEligible.length})`}
                  text={`勾选 IMAP (${selectedImapEligible.length})`}
                  disabled={busyBatch}
                />
              ) : null}
              <InlineCopyButton
                variant="outline"
                className="tabular-nums"
                resolveValue={selectedViewText}
                onBusyChange={setBusyBatch}
                label={`复制勾选查看链接 (${selectedVisibleIds.length})`}
                text={`勾选查看链接 (${selectedVisibleIds.length})`}
                disabled={busyBatch}
              />
              <Button
                type="button"
                variant="destructive"
                size="xs"
                className="tabular-nums"
                onClick={() => setBatchDeleteOpen(true)}
                disabled={busyBatch}
              >
                <Trash2 className="size-3.5" strokeWidth={1.7} />
                批量删除 ({selectedVisibleIds.length})
              </Button>
            </div>
          </div>
        ) : null}

        {/* Full-Bleed Table Panel */}
        <div id={ALIASES_TABLE_ID} className="flex flex-1 flex-col">
          <div className="mail-mobile-select">
            <Checkbox
              checked={allSelected ? true : someSelected ? 'indeterminate' : false}
              disabled={busyBatch || visibleItems.length === 0}
              onCheckedChange={(v) => toggleAll(v === true)}
              aria-label="全选当前页"
            />
            <span>全选当前页</span>
            <span className="mail-mobile-select-count">已选 {selectedVisibleIds.length} 个</span>
          </div>

          <Table className="mail-table aliases-table">
            <TableHeader>
              <TableRow>
                <TableHead className="mail-col-check w-11 pl-4 sm:pl-5">
                  <Checkbox
                    checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                    disabled={busyBatch || visibleItems.length === 0}
                    onCheckedChange={(v) => toggleAll(v === true)}
                    aria-label="全选当前页"
                  />
                </TableHead>
                <TableHead className="mail-col-address">外部邮箱 / 标签</TableHead>
                <TableHead className="mail-col-account">所属主号</TableHead>
                <TableHead className="mail-col-created">创建时间</TableHead>
                <TableHead className="mail-col-accessed">最近调用</TableHead>
                <TableHead className="mail-col-latest">最新来信</TableHead>
                <TableHead className="mail-col-status">同步状态</TableHead>
                <TableHead className="mail-col-actions pr-4 text-right sm:pr-5">快捷操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && items.length === 0 ? (
                Array.from({ length: 8 }).map((_, i) => (
                  <TableRow key={i} className="mail-empty-row">
                    <TableCell colSpan={8} className="px-5 py-3.5">
                      <Skeleton className="h-5 w-full" />
                    </TableCell>
                  </TableRow>
                ))
              ) : loadError ? (
                <TableRow className="mail-empty-row">
                  <TableCell colSpan={8} className="py-16 text-center text-[13px]">
                    <div className="flex flex-col items-center gap-2">
                      <span role="alert" className="max-w-full break-all whitespace-normal">{loadError}</span>
                      <Button type="button" variant="outline" size="xs" onClick={refresh}>重试</Button>
                    </div>
                  </TableCell>
                </TableRow>
              ) : visibleItems.length === 0 ? (
                <TableRow className="mail-empty-row">
                  <TableCell colSpan={8} className="py-16 text-center text-[13px] text-[var(--op-text-3)]">
                    <div className="flex flex-col items-center justify-center gap-2">
                      <span>
                        {quickFilter !== 'all' && items.length > 0
                          ? '本页没有符合快捷筛选条件的邮箱'
                          : activeQuery
                            ? '未找到匹配的邮箱'
                            : '暂无外部隐私邮箱'}
                      </span>
                      {activeQuery && !items.length && (
                        <Button variant="outline" size="xs" onClick={clearQuery}>清空搜索</Button>
                      )}
                      {hasMore && (
                        <Button variant="outline" size="xs" onClick={() => setRequest({ accountId: acctIdNum, query: activeQuery, page: page + 1 })}>
                          查看下一页
                        </Button>
                      )}
                      {quickFilter !== 'all' && items.length > 0 ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => setQuickFilter('all')}
                        >
                          查看当前页全部 ({items.length})
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ) : (
                visibleItems.map((item) => {
                  const checked = selectedIds.has(item.id);
                  const unread = unreadMap[item.address.toLowerCase()]?.unread || 0;
                  const acctLabel = formatAccountDisplay(
                    accountMap.get(item.account_id),
                    item.account_email
                  );
                  const imapReady = hasImapCredentials(item);
                  const legacyReady = hasLegacyDirectLink(item);
                  const addressCopied = copiedAction === `address-icon:${item.id}`;
                  const previewCopyKey = `preview-otp:${item.address.toLowerCase()}:${latestPreview?.id}`;
                  const previewCopied = previewCopiedKey === previewCopyKey;
                  return (
                    <Fragment key={item.id}>
                      <TableRow
                        inert={deletingIds?.has(item.id)}
                        tabIndex={0}
                        onKeyDown={(event) => handleListKeyDown(event, item)}
                        aria-label={`邮箱 ${item.address}`}
                        data-alias-row={item.id}
                        data-state={checked ? 'selected' : undefined}
                        data-unread={unread > 0 ? 'true' : undefined}
                      >
                      <TableCell className="mail-col-check pl-4 sm:pl-5">
                        <label className="-mx-2 flex min-h-9 cursor-pointer items-center px-2">
                          <Checkbox
                            checked={checked}
                            disabled={busyBatch}
                            onCheckedChange={(v) => toggleOne(item.id, v === true)}
                            aria-label={`选择 ${item.address}`}
                          />
                        </label>
                      </TableCell>
                      <TableCell className="mail-col-address">
                        <div className="mail-address-cell relative flex min-w-0 flex-col">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="link"
                                  size="xs"
                                  className="h-auto max-w-full justify-start px-0.5 py-0 text-left text-[12.5px] leading-snug font-semibold text-[var(--op-text-1)]"
                                  style={{ fontFamily: 'var(--ds-font-mono)' }}
                                  onClick={() => void copyWithFeedback(item.address, '邮箱地址已复制')}
                                >
                                  <span className="truncate">{item.address}</span>
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent className="max-w-[320px] break-all">
                                <span className="block">{item.address}</span>
                                <span className="block text-[length:var(--ds-font-xs)] opacity-70">
                                  点击复制
                                </span>
                              </TooltipContent>
                            </Tooltip>
                            {unread > 0 ? (
                              <span className="op-unread-pill">
                                {unread > 99 ? '99+' : unread} 封未读
                              </span>
                            ) : null}
                          </div>
                          {item.label ? (
                            <span className="mt-0.5 truncate px-0.5 text-[11.5px] text-[var(--op-text-3)]">
                              {item.label}
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell className="mail-col-account">
                        <span className="op-account-chip" title={acctLabel} style={accountDotStyle(item.account_id)}>
                          {acctLabel}
                        </span>
                      </TableCell>
                      <TableCell className="mail-col-created mail-col-time">
                        {formatShortTime(item.created_at)}
                      </TableCell>
                      <TableCell className="mail-col-accessed mail-col-time">
                        {formatShortTime(item.last_accessed_at)}
                      </TableCell>
                      <TableCell className="mail-col-latest mail-col-time">
                        {formatShortTime(item.latest_received_at)}
                      </TableCell>
                      <TableCell className="mail-col-status">
                        <SyncStatusBadge
                          enabled={item.enabled}
                          status={item.last_sync_status}
                          error={item.last_sync_error}
                        />
                      </TableCell>
                      <TableCell className="mail-col-actions pr-4 sm:pr-5">
                        <div className="mail-actions">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                type="button"
                                variant="outline"
                                size="icon-xs"
                                className="aliases-r51-action"
                                onClick={() => openInbox(item.address, false)}
                                aria-label={
                                  unread > 0 ? `查看邮件（${unread} 封未读）` : '查看邮件'
                                }
                              >
                                <MailOpen className="size-3" strokeWidth={1.75} />
                                <span className="md:sr-only">读信</span>
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>
                              {unread > 0 ? `查看邮件（${unread} 封未读）` : '查看邮件'}
                            </TooltipContent>
                          </Tooltip>

                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                type="button"
                                variant="outline"
                                size="icon-xs"
                                className="aliases-r51-action size-8"
                                onClick={() => void toggleLatestPreview(item)}
                                aria-expanded={expandedAliasId === item.id}
                                aria-controls={expandedAliasId === item.id ? `latest-preview-${item.id}` : undefined}
                                aria-label={expandedAliasId === item.id ? '收起最新来信' : '预览最新来信'}
                              >
                                <Mail className="size-3.5" strokeWidth={1.7} />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>{expandedAliasId === item.id ? '收起最新来信' : '预览最新来信'}（O）</TooltipContent>
                          </Tooltip>

                          <Button
                            type="button"
                            variant="outline"
                            size="icon-xs"
                            className="aliases-r51-action size-8"
                            onClick={() => void copyWithCheck(item.address, `address-icon:${item.id}`)}
                            aria-label="复制邮箱地址"
                            data-copied={addressCopied}
                          >
                            <MorphIcon icon={addressCopied ? Check : CopyIcon} size={15} className="size-[15px]" />
                            <span className="md:hidden">复制</span>
                            <span className="sr-only" role="status">{addressCopied ? '邮箱地址已复制' : ''}</span>
                          </Button>

                          {imapReady ? (
                            <InlineCopyButton
                              variant="outline"
                              className="hidden h-[26px] gap-1 px-1.5 text-[11.5px] min-[1620px]:inline-flex"
                              resolveValue={async () => formatImapExportLine(item)}
                              label="复制 IMAP 凭证"
                              text="IMAP"
                            />
                          ) : null}

                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                type="button"
                                variant="outline"
                                size="icon-xs"
                                className="aliases-r51-action size-8"
                                onClick={() => setVaultTarget(item)}
                                aria-label="收藏为自用"
                              >
                                <Star
                                  className="size-3.5 text-[var(--op-status-warn)]"
                                  strokeWidth={1.7}
                                />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>移入自用收藏</TooltipContent>
                          </Tooltip>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                className="size-[26px]"
                                aria-label={`更多操作 · ${item.address}`}
                              >
                                <MoreHorizontal className="size-3.5" strokeWidth={1.7} />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-44">
                              <DropdownMenuItem onClick={() => void toggleLatestPreview(item)}>
                                <Mail className="size-3.5" strokeWidth={1.7} />
                                {expandedAliasId === item.id ? '收起最新来信' : '预览最新来信'}
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => handleCopyOtp(item)}>
                                <Copy className="size-3.5" strokeWidth={1.7} />
                                复制取码
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => handleCopyView(item)}>
                                <Link2 className="size-3.5" strokeWidth={1.7} />
                                复制查看链接
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => setVaultTarget(item)}>
                                <Star className="size-3.5" strokeWidth={1.7} />
                                移入自用收藏
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              {imapReady ? (
                                <DropdownMenuItem onClick={() => handleCopyImap(item)}>
                                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                                  复制 IMAP 格式
                                </DropdownMenuItem>
                              ) : null}
                              {legacyReady ? (
                                <DropdownMenuItem
                                  onClick={() =>
                                    copyWithFeedback(
                                      formatLegacyDirectLink(item),
                                      '已复制旧直达链接'
                                    )
                                  }
                                >
                                  <Link2 className="size-3.5" strokeWidth={1.7} />
                                  复制旧直达链接
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuItem onClick={() => setLabelTarget(item)}>
                                编辑邮箱标签
                              </DropdownMenuItem>
                              <DropdownMenuCheckboxItem
                                checked={item.enabled}
                                onCheckedChange={() => handleToggleEnabled(item)}
                              >
                                启用邮箱
                              </DropdownMenuCheckboxItem>
                              <DropdownMenuItem
                                onClick={() => navigate(`/accounts/${item.account_id}`)}
                              >
                                管理所属主号
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onSelect={() => handleRotate(item, 'key')}>
                                <KeyRound className="size-3.5" strokeWidth={1.7} />
                                轮换 API Key
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => handleRotate(item, 'credentials')}>
                                轮换整套凭证
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                onClick={() => setDeleteTarget(item)}
                              >
                                <Trash2 className="size-3.5" strokeWidth={1.7} />
                                删除邮箱
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                      </TableRow>
                      {expandedAliasId === item.id ? (
                        <TableRow
                          inert={deletingIds?.has(item.id)}
                          id={`latest-preview-${item.id}`}
                          onPointerEnter={pausePreview}
                          onPointerLeave={() => resumePreview(item.id)}
                          onFocus={pausePreview}
                          onBlur={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget)) {
                              queueMicrotask(() => resumePreview(item.id));
                            }
                          }}
                          className="aliases-r51-preview-row"
                          aria-label={`最新来信 ${item.address}`}
                        >
                          <TableCell colSpan={8} className="aliases-r51-preview-cell">
                            <div className="aliases-r51-preview" aria-live="polite">
                              {!reducedMotion ? (
                                <BorderBeam
                                  size={88}
                                  duration={12}
                                  borderWidth={1.25}
                                  colorFrom="var(--op-accent)"
                                  colorTo="var(--op-border-strong)"
                                />
                              ) : null}
                              {latestPreviewLoading ? (
                                <span className="aliases-r51-preview__muted">正在读取最新来信…</span>
                              ) : latestPreviewError ? (
                                <span className="aliases-r51-preview__error flex flex-wrap items-center gap-2 whitespace-normal break-all" role="alert">
                                  {latestPreviewError}
                                  <Button variant="outline" size="xs" onClick={() => void toggleLatestPreview(item, true)}>重试</Button>
                                </span>
                              ) : latestPreview ? (
                                <>
                                  <Mail className="aliases-r51-preview__icon size-8" aria-hidden="true" />
                                  <div className="aliases-r51-preview__heading">
                                    <div className="flex min-w-0 items-center gap-2">
                                      <strong className="max-w-full truncate">{latestPreview.from || '未知发件人'}</strong>
                                      <span className="truncate">{latestPreview.subject || '无主题'}</span>
                                    </div>
                                    <span>{formatShortTime(latestPreview.received_at)}</span>
                                  </div>
                                  <div className="aliases-r51-preview__meta">
                                    {latestPreview.otp?.trim() ? (
                                      <span className="aliases-r51-preview__otp-wrap">
                                        <code className="aliases-r51-preview__otp">{latestPreview.otp.trim()}</code>
                                        <button
                                          type="button"
                                          className="aliases-r51-preview__copy"
                                          onClick={() => void copyPreviewWithCheck(latestPreview.otp.trim(), previewCopyKey)}
                                          aria-label="复制验证码"
                                          data-copied={previewCopied}
                                        >
                                          <MorphIcon icon={previewCopied ? Check : CopyIcon} size={14} className="size-3.5" />
                                          <span className="sr-only">{previewCopied ? '验证码已复制' : ''}</span>
                                        </button>
                                      </span>
                                    ) : (
                                      <span className="aliases-r51-preview__muted">未提取验证码</span>
                                    )}
                                  </div>
                                </>
                              ) : (
                                <span className="aliases-r51-preview__muted">暂无最新来信</span>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  );
                })
              )}
            </TableBody>
          </Table>

          {/* Sticky Bottom Table Footer */}
          <footer className="op-table-footer flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--op-text-3)]">
            <span className="tabular-nums">
              {data && `第 ${page + 1} 页 · `}
              {!data ? (loading ? '加载中…' : '加载失败') : !hasPageItems
                ? `共 ${total} 条`
                : hasExactTotal
                  ? `显示 ${rangeStart} - ${rangeEnd} 条，共 ${total} 条`
                  : `显示第 ${rangeStart} - ${rangeEnd} 条`}
              {data && quickFilter !== 'all' ? ` · 筛出 ${visibleItems.length} 个` : ''}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 px-2.5 text-[12px]"
                disabled={!data || page === 0}
                onClick={() => setRequest({ accountId: acctIdNum, query: activeQuery, page: page - 1 })}
              >
                上一页
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 px-2.5 text-[12px]"
                disabled={!hasMore}
                onClick={() => setRequest({ accountId: acctIdNum, query: activeQuery, page: page + 1 })}
              >
                下一页
              </Button>
            </div>
          </footer>
        </div>

        <AliasCreateModal
          open={createOpen}
          accounts={accounts}
          {...(acctIdNum === null ? {} : { fixedAccountId: acctIdNum })}
          onOpenChange={setCreateOpen}
          onSuccess={() => reloadLatest()}
        />

        {rotation && (
          <RotateCredentialDialog
            target={rotation}
            onClose={() => setRotation(null)}
            onRotated={() => reloadLatest()}
          />
        )}

        <NoteModal
          open={Boolean(vaultTarget)}
          onOpenChange={(o) => !o && setVaultTarget(null)}
          title="移入自用收藏"
          address={vaultTarget?.address || ''}
          description="移入后将从外部列表隔离，并受防误删保护。"
          confirmLabel="确认移入"
          onSubmit={handleVaultAdd}
        />

        <NoteModal
          open={Boolean(labelTarget)}
          onOpenChange={(o) => !o && setLabelTarget(null)}
          title="编辑邮箱标签"
          fieldLabel="邮箱标签（可选）"
          placeholder="例如：项目通知"
          address={labelTarget?.address || ''}
          initialNote={labelTarget?.label || ''}
          description="标签用于识别外部邮箱，留空可清除。"
          confirmLabel="保存"
          onSubmit={handleLabelSave}
        />

        <ConfirmDialog
          open={Boolean(deleteTarget)}
          onOpenChange={(o) => !o && setDeleteTarget(null)}
          title="删除隐私邮箱"
          description={`确定永久删除 ${deleteTarget?.address || ''} 吗？\n相关凭证和邮件记录将被清除，不可恢复。`}
          confirmLabel="删除"
          destructive
          onConfirm={handleDeleteOne}
        />

        <ConfirmDialog
          open={batchDeleteOpen && selectedVisibleIds.length > 0}
          onOpenChange={setBatchDeleteOpen}
          title={`批量删除 ${selectedVisibleIds.length} 个邮箱`}
          description="此操作将永久删除所选的外部隐私邮箱及其邮件记录，不可恢复。"
          confirmLabel="确认删除"
          destructive
          loading={busyBatch}
          onConfirm={handleBatchDelete}
        />
      </BlurFade>
    </>
  );
}
