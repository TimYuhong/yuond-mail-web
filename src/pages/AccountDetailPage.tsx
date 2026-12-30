import { ListHoverPill } from '@/components/ListHoverPill';
import { modalLoaders } from '../lib/modalLoaders';
import { useListTransition } from '@/hooks/useListTransition';
import { MailboxListToolbar } from '@/components/MailboxListToolbar';
import { LatestMailPreview, ClosingPreviewRow } from '@/components/LatestMailPreview';
import { useMailPreviewRows } from '@/components/useMailPreviewRows';
import { useUnreadPreviewWarmup } from '@/components/useUnreadPreviewWarmup';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { MailStatLink } from '../components/MailArtwork';
import { ConsoleRefresh } from '../components/ConsoleRefresh';
import { ConsoleSearch } from '@/components/ConsoleSearch';
import { BatchQuantity, useBatchGeneration } from '../components/BatchGeneration';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Calendar,
  ChevronRight,
  Clock,
  Download,
  Inbox,
  KeyRound,
  Loader2,
  LogOut,
  Mail,
  MailOpen,
  Mails,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  Star,
  Trash2,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import JellyRadio from '@/components/JellyRadio';
import './mail-layout.css';
import './account-mail-list.css';
import { AccountAliasRow } from '../components/AccountAliasRow';
import { AccountMark } from '../components/AccountMark';
import { useAccountTransition } from '../components/accountTransition';
import { useAccountLight } from '../components/useAccountLight';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { InlineCopyButton } from '../components/InlineCopyButton';
import {
  StatusDot,
  SyncStatusBadge,
  type StatusDotTone,
} from '../components/MailBadges';
import { RotateCredentialDialog, type RotationTarget } from '../components/RotateCredentialDialog';
import { useAliasMailRefresh } from '../components/useAliasMailRefresh';
import { NoteModal } from '../components/NoteModal';
import { useAuthCore, useUnreadMap, useVaultUnread } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { useLazyModals } from '../hooks/useLazyModals';
import { api, ApiError } from '../lib/api';
import { reconcileAliasItems } from '../lib/aliasReconcile';
import {
  downloadTextFile,
  formatAccountDisplay,
  formatImapExportLine,
  formatShortTime,
  formatUnreadCount,
  groupAliasesByDate,
  hasImapCredentials,
  isCustomAccount,
  parseStrictPositiveInt,
  accountSuffix,
  usesLocalRelay,
  resolveAbsoluteUrl,
  type AliasDateGroup,
} from '../lib/format';
import type {
  Account,
  AliasItem,
  AppleSessionInfo,
  AutoCreationInfo,
} from '../lib/types';

interface BatchProgress {
  label: string;
  completed: number;
  total: number;
}


const INITIAL_VISIBLE_ALIAS_ROWS = 10;
const VISIBLE_ALIAS_ROW_BATCH = 30;
const warmupAliasId = (item: AliasItem) => item.id;

function sameGroupKeys(current: Set<string>, nextKeys: string[]): boolean {
  return current.size === nextKeys.length && nextKeys.every((key) => current.has(key));
}

function isAutoCreationActive(info: AutoCreationInfo | null): boolean {
  if (!info) return false;
  const state = (info.task_state || info.status || '').toLowerCase();
  const target = Number(info.target_count || 0);
  const completed = Number(info.completed_count || 0);
  if (
    ['completed', 'done', 'finished', 'succeeded', 'success'].includes(state) ||
    (target > 0 && completed >= target && !info.enabled)
  ) {
    return false;
  }
  if (state.includes('paus')) return true;
  return Boolean(info.enabled);
}

function autoCreationStatus(info: AutoCreationInfo): {
  label: string;
  tone: StatusDotTone;
} {
  const state = (info.task_state || info.status || '').toLowerCase();
  const completed = Number(info.completed_count || 0);
  const target = Number(info.target_count || 0);
  if (!isAutoCreationActive(info)) {
    return { label: '无进行中任务', tone: 'muted' };
  }
  const progressText = target > 0 ? ` · ${completed} / ${target}` : '';
  if (state.includes('paus')) return { label: `已暂停${progressText}`, tone: 'warn' };
  return { label: `进行中${progressText}`, tone: 'ok' };
}

function useAccountsReturnPath() {
  const { state } = useLocation();
  const search = state?.accountsSearch;
  const forwarding = state?.fromForwarding === true;
  const path = forwarding ? '/forwarding' : '/accounts';
  return {
    accountsPath: typeof search === 'string' && search.startsWith('?') ? path + search : path,
    listName: forwarding ? '转发设置' : '主号管理',
  };
}

export function AccountDetailPage() {
  const navigate = useNavigate();
  const { accountsPath, listName } = useAccountsReturnPath();
  const { id } = useParams();
  const rawId = (id || '').trim();
  const validId = /^\d+$/.test(rawId) ? Number(rawId) : 0;
  if (!Number.isSafeInteger(validId) || validId <= 0) {
    return (
      <>
        <PageTopbar
          leading={
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 gap-1 px-2 text-[12px]"
              onClick={() => navigate(accountsPath)}
              aria-label={`返回${listName}`}
            >
              <ArrowLeft className="size-3.5" strokeWidth={1.7} />
              <span>{listName}</span>
            </Button>
          }
          title="主号详情"
        />
        <div className="op-card space-y-3 p-6 text-center">
          <p className="text-[13px] text-[var(--op-text-3)]">未找到该主号</p>
          <Button variant="outline" size="sm" asChild>
            <Link to={accountsPath}>返回{listName}</Link>
          </Button>
        </div>
      </>
    );
  }
  return <AccountDetailContent key={validId} accountId={validId} />;
}

function AccountDetailContent({ accountId }: { accountId: number }) {
  const transition = useAccountTransition(accountId, 'detail');
  const { handlers, light } = useAccountLight();
  const navigate = useNavigate();
  const { accountsPath, listName } = useAccountsReturnPath();
  const { openInbox, copyWithFeedback, refreshUnread, refreshVaultUnread, inboxTarget, sessionGen } = useAuthCore();
  const reducedMotion = usePrefersReducedMotion();
  const unreadMap = useUnreadMap();
  const vaultUnread = useVaultUnread();

  const [account, setAccount] = useState<Account | null>(null);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [appleSession, setAppleSession] = useState<AppleSessionInfo | null>(null);
  const [autoCreation, setAutoCreation] = useState<AutoCreationInfo | null>(null);
  const [vaultCount, setVaultCount] = useState<number | null>(null);
  const [vaultError, setVaultError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [lastUpdate, setLastUpdate] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const directoryPanel = useRef<HTMLDivElement>(null);
  useListTransition(directoryPanel, unreadOnly ? 'unread' : 'all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncingApple, setSyncingApple] = useState(false);

  const { raw: randomCount, setRaw: setRandomCount, amount, report } = useBatchGeneration(String(accountId));
  const [reviewRandom, setReviewRandom] = useState(false);
  const [randomBusy, setRandomBusy] = useState(false);
  const [autoTargetCount, setAutoTargetCount] = useState('10');
  const [autoBusy, setAutoBusy] = useState(false);
  const [createNowBusy, setCreateNowBusy] = useState(false);
  const [createNowCooldown, setCreateNowCooldown] = useState(0);
  const [mailHost, setMailHost] = useState('');
  const [mailHostState, setMailHostState] = useState<'loading' | 'ready' | 'error'>('loading');

  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [openGroupKeys, setOpenGroupKeys] = useState<Set<string>>(new Set());
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({});
  const pendingFocusIdRef = useRef<number | null>(null);
  const groupsRef = useRef<AliasDateGroup[]>([]);
  const initialGroupRef = useRef(false);
  const prevQueryRef = useRef('');
  const detailRequest = useRef<AbortController | null>(null);
  const vaultRequest = useRef<AbortController | null>(null);
  const mailHostRequest = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const syncTimerRef = useRef<number | null>(null);

  const pendingMenuModal = useRef<'account' | 'alias' | null>(null);
  const [deleteAccountOpen, setDeleteAccountOpen] = useState(false);
  const [appleLogoutOpen, setAppleLogoutOpen] = useState(false);
  const [vaultTarget, setVaultTarget] = useState<AliasItem | null>(null);
  const [labelTarget, setLabelTarget] = useState<AliasItem | null>(null);
  const [deleteAliasTarget, setDeleteAliasTarget] = useState<AliasItem | null>(null);

  // Apple 2FA auth dialog
  const [appleOpen, setAppleOpen] = useState(false);
  const [appleStep, setAppleStep] = useState<'password' | 'verify'>('password');
  const [appleId, setAppleId] = useState('');
  const [appleRegion, setAppleRegion] = useState<'global' | 'cn'>('global');
  const [applePassword, setApplePassword] = useState('');
  const [appleCode, setAppleCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [appleFlow, setAppleFlow] = useState('');
  const [appleBusy, setAppleBusy] = useState(false);
  const appleAttempt = useRef<symbol | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detailRequest.current?.abort();
      vaultRequest.current?.abort();
      mailHostRequest.current?.abort();
      appleAttempt.current = null;
      if (syncTimerRef.current) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, []);

  const refreshMailHost = useCallback(() => {
    if (!mountedRef.current) return;
    mailHostRequest.current?.abort();
    mailHostRequest.current = new AbortController();
    const { signal } = mailHostRequest.current;
    setMailHostState('loading');
    api
      .listDomains(signal)
      .then((res) => {
        if (!mountedRef.current || signal.aborted) return;
        setMailHost(res.mail_host || '');
        setMailHostState('ready');
      })
      .catch(() => {
        if (!mountedRef.current || signal.aborted) return;
        setMailHost('');
        setMailHostState('error');
      });
  }, []);

  useEffect(() => {
    refreshMailHost();
  }, [refreshMailHost]);

  useEffect(() => {
    if (createNowCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCreateNowCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [createNowCooldown > 0]);

  const loadVaultCount = useCallback(async () => {
    if (!mountedRef.current) return;
    vaultRequest.current?.abort();
    vaultRequest.current = new AbortController();
    const { signal } = vaultRequest.current;
    try {
      const res = await api.listVault({ accountId, signal });
      if (!mountedRef.current || signal.aborted) return;
      setVaultCount(typeof res.account_vault_count === 'number' ? res.account_vault_count : res.items.length);
      setVaultError('');
    } catch (err) {
      if (!mountedRef.current || signal.aborted) return;
      setVaultCount(null);
      setVaultError(err instanceof Error && err.message ? err.message : '读取失败');
    }
  }, [accountId]);

  const loadDetail = useCallback(
    async (silent = false, mailOnly = false) => {
      if (!accountId || !mountedRef.current) return;
      detailRequest.current?.abort();
      detailRequest.current = new AbortController();
      const { signal } = detailRequest.current;
      if (!silent) setLoading(true);
      if (silent && !mailOnly) api.invalidateDirectory();
      try {
        const res = await api.getAccountDetail(accountId, signal);
        if (!mountedRef.current || signal.aborted) return;
        if (res.account.id !== accountId) throw new Error('主号详情与请求不匹配');
        setDetailError('');
        setLastUpdate(new Date().toLocaleTimeString());
        setAccount(res.account);
        setAliases((prev) => reconcileAliasItems(prev, res.aliases));
        setAppleSession(res.apple_session || null);
        setAutoCreation(res.auto_creation || null);
        if (res.account_vault_count !== undefined) {
          vaultRequest.current?.abort();
          setVaultCount(res.account_vault_count);
          setVaultError('');
        } else if (!mailOnly) {
          void loadVaultCount();
        }
        if (mailOnly) return;
        if (
          isAutoCreationActive(res.auto_creation || null) &&
          res.auto_creation?.target_count &&
          res.auto_creation.target_count > 0
        ) {
          setAutoTargetCount(String(res.auto_creation.target_count));
        } else {
          setAutoTargetCount((prev) => {
            const parsed = parseStrictPositiveInt(prev, 1, 1000);
            return parsed ? prev : '10';
          });
        }
      } catch (err) {
        if (!mountedRef.current || signal.aborted) return;
        if (!mailOnly) void loadVaultCount();
        if (err instanceof ApiError && err.status === 404) {
          setAccount(null);
          setAliases([]);
          setDetailError('');
        } else {
          setDetailError(err instanceof Error && err.message ? err.message : '加载主号详情失败');
        }
      } finally {
        if (mountedRef.current && !signal.aborted) setLoading(false);
      }
    },
    [accountId, loadVaultCount]
  );

  useAliasMailRefresh(aliases, () => loadDetail(true, true));

  useEffect(() => {
    loadDetail(false);
  }, [loadDetail]);

  // Live counts can repaint a badge without sorting every date group again.
  const unreadFilter = unreadOnly ? unreadMap : null;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q && !unreadFilter) return aliases;
    return aliases.filter(a => (!unreadFilter || unreadFilter[a.address.toLowerCase()]?.unread > 0) &&
      (!q || a.address.toLowerCase().includes(q) || (a.label || '').toLowerCase().includes(q)));
  }, [aliases, query, unreadFilter]);

  const groups = useMemo(() => groupAliasesByDate(filtered), [filtered]);
  // Only mounted rows participate in preview, warmup and focus restoration.
  // A collapsed group must never retain an open message or a pending exit.
  const directories = useMemo(() => groups.map(group => {
    const open = openGroupKeys.has(group.key);
    const limit = typeof IntersectionObserver === 'undefined'
      ? group.items.length : visibleCounts[group.key] ?? INITIAL_VISIBLE_ALIAS_ROWS;
    return { group, open, rows: open ? group.items.slice(0, limit) : [] };
  }), [groups, openGroupKeys, visibleCounts]);
  const visibleItems = useMemo(() => directories.flatMap(entry => entry.rows), [directories]);
  // All date tables share column widths and breakpoints, so observe just the first open header.
  const firstOpen = directories.find(entry => entry.open);
  const hasImap = useMemo(() => aliases.some(hasImapCredentials), [aliases]);
  const getUnread = useCallback((item: AliasItem) =>
    unreadMap[item.address.toLowerCase()]?.unread ?? 0, [unreadMap]);
  const { externalUnread, unreadMailboxes } = useMemo(() => {
    let externalUnread = 0;
    let unreadMailboxes = 0;
    for (const item of aliases) {
      const count = getUnread(item);
      externalUnread += count;
      if (count > 0) unreadMailboxes++;
    }
    return { externalUnread, unreadMailboxes };
  }, [aliases, getUnread]);

  useUnreadPreviewWarmup(visibleItems, sessionGen, getUnread, warmupAliasId, directoryPanel);
  const {
    colSpan, headerRef,
    expandedAliasId, exits, openingHeight, toggleLatestPreview, closeLatestPreview, dismissPreview, finishClosing,
  } = useMailPreviewRows(visibleItems, reducedMotion);

  useLayoutEffect(() => {
    closeLatestPreview();
  }, [closeLatestPreview, query, unreadOnly, sessionGen]);

  const filteredIds = useMemo(() => new Set(filtered.map((x) => x.id)), [filtered]);
  useLayoutEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  useEffect(() => {
    setSelectedIds((prev) => {
      const next = new Set<number>();
      prev.forEach((id) => {
        if (filteredIds.has(id)) next.add(id);
      });
      if (next.size === prev.size) return prev;
      return next;
    });
  }, [filteredIds]);

  useLayoutEffect(() => {
    if (initialGroupRef.current) return;
    if (groups.length === 0) return;
    initialGroupRef.current = true;
    setOpenGroupKeys(new Set([groups[0].key]));
  }, [groups]);

  useLayoutEffect(() => {
    const q = unreadOnly ? 'unread:' + query.trim() : query.trim();
    const prev = prevQueryRef.current;
    if (q && q !== prev) {
      const nextKeys = groups.map((g) => g.key);
      setOpenGroupKeys((current) => (sameGroupKeys(current, nextKeys) ? current : new Set(nextKeys)));
    } else if (!q && prev) {
      const nextKeys = groups[0] ? [groups[0].key] : [];
      setOpenGroupKeys((current) => (sameGroupKeys(current, nextKeys) ? current : new Set(nextKeys)));
    }
    prevQueryRef.current = q;
  }, [query, unreadOnly, groups]);

  useEffect(() => {
    const pendingId = pendingFocusIdRef.current;
    if (pendingId === null) return;
    pendingFocusIdRef.current = null;
    document
      .querySelector<HTMLElement>(`#alias-date-directories tr[data-alias-id="${pendingId}"]`)
      ?.focus();
  }, [groups, openGroupKeys, visibleCounts]);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const container = document.getElementById('alias-date-directories');
    if (!container) return;
    const sentinels = container.querySelectorAll<HTMLElement>('[data-alias-reveal]');
    if (sentinels.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const keys: string[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const key = entry.target.getAttribute('data-alias-reveal');
          if (key && !keys.includes(key)) keys.push(key);
        }
        if (keys.length === 0) return;
        setVisibleCounts((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const key of keys) {
            const group = groupsRef.current.find((entry) => entry.key === key);
            if (!group) continue;
            const current = prev[key] ?? INITIAL_VISIBLE_ALIAS_ROWS;
            const limit = Math.min(group.items.length, current + VISIBLE_ALIAS_ROW_BATCH);
            if (limit > current) {
              next[key] = limit;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { rootMargin: '320px 0px' }
    );
    sentinels.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [groups, openGroupKeys, visibleCounts]);

  const revealGroupCount = useCallback((key: string, minimum: number) => {
    setVisibleCounts((prev) => {
      const current = prev[key] ?? INITIAL_VISIBLE_ALIAS_ROWS;
      if (minimum <= current) return prev;
      return { ...prev, [key]: minimum };
    });
  }, []);

  const handleRowKeyDown = useCallback(
    (
      event: React.KeyboardEvent<HTMLTableRowElement>,
      item: AliasItem,
      groupKey: string,
      rowIndex: number,
      groupTotal: number
    ) => {
      if (
        event.target !== event.currentTarget ||
        event.nativeEvent.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        // Normal movement stays inside the current date group. Only a group boundary
        // needs a document lookup or another batch of rows.
        const step = event.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling';
        let adjacent = event.currentTarget[step];
        while (adjacent && !adjacent.hasAttribute('data-alias-id')) adjacent = adjacent[step];
        if (adjacent instanceof HTMLElement) {
          adjacent.focus();
          return;
        }
        if (event.key === 'ArrowDown' && rowIndex + 1 < groupTotal) {
          const group = groupsRef.current.find((entry) => entry.key === groupKey);
          const nextItem = group?.items[rowIndex + 1];
          if (nextItem) {
            pendingFocusIdRef.current = nextItem.id;
            revealGroupCount(groupKey, rowIndex + 1 + VISIBLE_ALIAS_ROW_BATCH);
            return;
          }
        }
        const rows = Array.from(
          document.querySelectorAll<HTMLElement>('#alias-date-directories tr[data-alias-id]')
        );
        rows[rows.indexOf(event.currentTarget) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
      } else if (!event.repeat && event.key.toLowerCase() === 'o' && !batchBusy) {
        event.preventDefault();
        toggleLatestPreview(item, event.currentTarget);
      } else if (!event.repeat && event.key === 'Enter') {
        openInbox(item.address, false);
      } else if (!event.repeat && event.key.toLowerCase() === 'c') {
        void copyWithFeedback(item.address, '邮箱地址已复制');
      }
    },
    [batchBusy, copyWithFeedback, openInbox, revealGroupCount, toggleLatestPreview]
  );

  const appleAuthenticated = useMemo(() => {
    if (!appleSession) return false;
    const st = (appleSession.status || '').toLowerCase();
    if (['authenticated', 'active', 'connected', 'valid', 'ok'].includes(st)) return true;
    if (['unauthenticated', 'expired', 'logged_out', 'none'].includes(st)) return false;
    return Boolean(appleSession.authenticated_at || appleSession.expires_at);
  }, [appleSession]);

  const selectedItems = useMemo(
    () => filtered.filter((x) => selectedIds.has(x.id)),
    [filtered, selectedIds]
  );
  const selectionKey = useMemo(() => selectedItems.map(item => item.id).join(','), [selectedItems]);
  const selectedPerGroup = useMemo(() => {
    const counts = new Map<string, number>();
    if (!selectedIds.size) return counts;
    for (const group of groups) {
      let count = 0;
      for (const item of group.items) if (selectedIds.has(item.id)) count++;
      counts.set(group.key, count);
    }
    return counts;
  }, [groups, selectedIds]);
  useEffect(() => { setBatchDeleteOpen(false); }, [selectionKey]);
  const imapEligible = useMemo(() => selectedItems.filter(hasImapCredentials), [selectedItems]);

  const custom = isCustomAccount(account);
  const singleAccountList = useMemo(() => (account ? [account] : []), [account]);
  const maddyConnected = mailHostState === 'ready' && usesLocalRelay(account, mailHost);
  const relayStatus = useMemo(() => {
    if (mailHostState === 'loading') {
      return { tone: 'muted' as const, label: '转发状态检测中' };
    }
    if (mailHostState === 'error' || !mailHost) {
      return { tone: 'muted' as const, label: '转发状态未知' };
    }
    if (maddyConnected) return { tone: 'ok' as const, label: 'Maddy 转发已绑定' };
    return { tone: 'muted' as const, label: 'iCloud 直连' };
  }, [maddyConnected, mailHostState, mailHost]);

  const refreshUnreadNow = () => {
    void refreshUnread();
    void refreshVaultUnread();
  };

  const handleSync = async () => {
    if (!account) return;
    api.invalidateDirectory();
    setSyncing(true);
    try {
      await api.syncAccount(account.id);
      toast.success('已触发同步');
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        loadDetail(true);
        refreshUnreadNow();
      }, 600);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleSyncAppleAliases = async () => {
    if (!account) return;
    setSyncingApple(true);
    try {
      const s = await api.syncAppleAliases(account.id);
      toast.success(`已同步苹果隐藏邮箱（新增 ${s.created_count || 0} 个）`);
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步别名失败');
    } finally {
      setSyncingApple(false);
    }
  };

  const closeAppleDialog = () => {
    appleAttempt.current = null;
    setAppleBusy(false);
    setAppleOpen(false);
    setApplePassword('');
    setAppleCode('');
    setChallengeId('');
    setAppleFlow('');
  };

  const openAppleDialog = () => {
    appleAttempt.current = null;
    setAppleBusy(false);
    setAppleStep('password');
    setAppleId(appleSession?.apple_id || account?.email || '');
    setAppleRegion(appleSession?.region === 'cn' ? 'cn' : 'global');
    setApplePassword('');
    setAppleCode('');
    setChallengeId('');
    setAppleFlow('');
    setAppleOpen(true);
  };

  const handleAppleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account || !appleOpen || appleAttempt.current) return;
    const attempt = Symbol();
    appleAttempt.current = attempt;
    setAppleBusy(true);
    try {
      if (appleStep === 'password') {
        if (!appleId.trim()) {
          toast.error('请输入 Apple ID');
          return;
        }
        if (!applePassword) {
          toast.error('请输入 Apple 账户密码');
          return;
        }
        const res = await api.startAppleAuth(account.id, {
          apple_id: appleId,
          password: applePassword,
          region: appleRegion,
        });
        if (appleAttempt.current !== attempt) return;
        setAppleFlow(res.flow || '');
        if (
          res.challenge_id ||
          res.status === 'verification_required' ||
          res.status === '2fa_required'
        ) {
          setChallengeId(res.challenge_id || '');
          setAppleStep('verify');
          toast.info('请输入 Apple 双重认证验证码');
        } else {
          toast.success('Apple 会话已连接');
          closeAppleDialog();
          loadDetail(true);
        }
      } else {
        if (!appleCode.trim()) {
          toast.error('请输入 6 位双重认证验证码');
          return;
        }
        await api.verifyAppleAuth(account.id, {
          code: appleCode,
          challenge_id: challengeId,
          flow: appleFlow || undefined,
        });
        if (appleAttempt.current !== attempt) return;
        toast.success('Apple 双重认证成功');
        closeAppleDialog();
        loadDetail(true);
      }
    } catch (err) {
      if (appleAttempt.current !== attempt) return;
      toast.error(err instanceof Error ? err.message : 'Apple 认证失败');
    } finally {
      if (appleAttempt.current === attempt) {
        appleAttempt.current = null;
        setAppleBusy(false);
      }
    }
  };

  const handleAppleLogout = async () => {
    if (!account) return;
    try {
      await api.clearAppleAuth(account.id);
      toast.success('已退出 Apple 登录');
      setAppleLogoutOpen(false);
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '退出 Apple 登录失败');
    }
  };

  const handleDeleteAccount = async () => {
    if (!account) return;
    try {
      await api.deleteAccount(account.id);
      toast.success('主号已删除');
      navigate(accountsPath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleRandomGenerate = async () => {
    if (!account) return;
    const count = amount;
    if (count === null) {
      toast.error('数量请输入 1 到 1000 之间的整数');
      return;
    }
    setRandomBusy(true);
    try {
      const created = await api.createRandomAliases(account.id, count);
      report(created);
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '生成失败');
    } finally {
      setRandomBusy(false);
    }
  };

  const handleCreateAliasNow = async () => {
    if (!account || createNowBusy || createNowCooldown > 0) return;
    setCreateNowBusy(true);
    try {
      const alias = await api.createAliasNow(account.id);
      toast.success(`已立即创建 ${alias.address}`);
      setCreateNowCooldown(15);
      loadDetail(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        toast.error(err.message || '创建过于频繁，请稍后再试');
      } else {
        toast.error(err instanceof Error ? err.message : '立即创建失败');
      }
    } finally {
      setCreateNowBusy(false);
    }
  };

  const handleAutoCreation = async (enabled: boolean) => {
    if (!account) return;
    let targetCount: number | undefined;
    if (enabled) {
      const parsed = parseStrictPositiveInt(autoTargetCount, 1, 1000);
      if (parsed === null) {
        toast.error('目标数量请输入 1 到 1000 之间的整数');
        return;
      }
      targetCount = parsed;
    }
    setAutoBusy(true);
    try {
      await api.updateAutoCreation(account.id, enabled, targetCount);
      toast.success(enabled ? '已提交自动生成任务' : '已停止自动生成任务');
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    } finally {
      setAutoBusy(false);
    }
  };

  const getLinkCopyValue = useCallback(async (item: AliasItem, kind: 'otp' | 'view') => {
    try {
      const link = await api.getViewLink(item.address);
      if (kind === 'view') return link.short_view_url;
      const shortOtpUrl = link.short_code ? link.short_otp_url : '';
      const otpUrl = shortOtpUrl || resolveAbsoluteUrl(item.otp_url_path);
      if (!otpUrl) {
        toast.error('未获取到取码链接');
        return null;
      }
      return `${item.address}----${otpUrl}`;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取失败');
      return null;
    }
  }, []);

  const copyMenuLink = useCallback(async (item: AliasItem, kind: 'otp' | 'view') => {
    const value = await getLinkCopyValue(item, kind);
    if (value !== null) {
      await copyWithFeedback(value, kind === 'otp' ? '已复制取码短链' : '已复制查看链接');
    }
  }, [copyWithFeedback, getLinkCopyValue]);

  const handleVaultAdd = async (note: string) => {
    if (!vaultTarget) return;
    await api.addToVault(vaultTarget.address, note);
    if (expandedAliasId === vaultTarget.id) closeLatestPreview();
    toast.success('已移入自用收藏');
    setVaultTarget((current) => current === vaultTarget ? null : current);
    refreshUnread();
    refreshVaultUnread();
    loadDetail(true);
  };

  const handleLabelSave = async (label: string) => {
    if (!labelTarget) return;
    await api.patchAlias(labelTarget.id, { label });
    toast.success('邮箱标签已更新');
    setLabelTarget((current) => current === labelTarget ? null : current);
    loadDetail(true);
  };

  const handleToggleEnabled = useCallback(async (item: AliasItem) => {
    try {
      await api.patchAlias(item.id, { enabled: !item.enabled });
      toast.success(item.enabled ? '已停用' : '已启用');
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    }
  }, [loadDetail]);

  const [rotation, setRotation] = useState<RotationTarget | null>(null);
  const modals = useLazyModals(modalLoaders, {
    blocked: Boolean(
      deleteAccountOpen ||
        appleLogoutOpen ||
        batchDeleteOpen ||
        appleOpen ||
        vaultTarget ||
        labelTarget ||
        deleteAliasTarget ||
        rotation
    ),
  });
  const menuProps = {
    align: 'end' as const,
    onCloseAutoFocus() {
      const next = pendingMenuModal.current;
      if (!next) return;
      pendingMenuModal.current = null;
      void modals.open(next, 'topbar-menu');
    },
  };
  const handleRotate = useCallback(({ id, address }: AliasItem, mode: RotationTarget['mode']) => {
    setRotation({ id, address, mode });
  }, []);

  const handleDeleteAlias = async () => {
    if (!deleteAliasTarget) return;
    try {
      await api.deleteAlias(deleteAliasTarget.id);
      if (expandedAliasId === deleteAliasTarget.id) closeLatestPreview();
      toast.success('已删除');
      setDeleteAliasTarget(null);
      refreshUnread();
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const prepareBatchLinks = async (kind: 'otp' | 'view', exportFile = false) => {
    const targets = selectedItems;
    if (targets.length === 0) {
      toast.info('请先选择邮箱');
      return null;
    }
    if (exportFile) setBatchBusy(true);
    try {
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
        return null;
      }
      if (lines.length < targets.length) {
        toast.info(`已获取 ${lines.length} 条${kind === 'otp' ? '取码' : '查看链接'}${skippedNote}`);
      }
      return lines.join('\n');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量获取短链失败');
      return null;
    } finally {
      if (exportFile) setBatchBusy(false);
      setBatchProgress(null);
    }
  };

  const getBatchImapValue = async () => {
    if (imapEligible.length === 0) {
      toast.info('所选邮箱没有完整 IMAP 凭证');
      return null;
    }
    return imapEligible.map(formatImapExportLine).join('\n');
  };

  const handleBatchDelete = async () => {
    const ids = selectedItems.map((item) => item.id);
    if (ids.length === 0) return;
    if (expandedAliasId !== null && selectedIds.has(expandedAliasId)) closeLatestPreview();
    setBatchBusy(true);
    setBatchDeleteOpen(false);
    setBatchProgress({ label: '正在批量删除', completed: 0, total: ids.length });
    let okCount = 0;
    let failCount = 0;
    for (const [index, aliasId] of ids.entries()) {
      try {
        await api.deleteAlias(aliasId);
        okCount += 1;
      } catch {
        failCount += 1;
      }
      setBatchProgress({ label: '正在批量删除', completed: index + 1, total: ids.length });
    }
    setBatchProgress(null);
    setBatchBusy(false);
    setSelectedIds(new Set());
    if (failCount > 0) toast.warning(`已删除 ${okCount} 个，跳过/失败 ${failCount} 个`);
    else toast.success(`已删除 ${okCount} 个隐私邮箱`);
    refreshUnread();
    loadDetail(true);
  };

  const toggleGroup = (key: string) => {
    const closing = openGroupKeys.has(key);
    setOpenGroupKeys((prev) => {
      const next = new Set(prev);
      if (closing) next.delete(key);
      else next.add(key);
      return next;
    });
    if (closing) {
      setVisibleCounts((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const toggleOne = useCallback((id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const groupSelectionState = (group: AliasDateGroup): boolean | 'indeterminate' => {
    const count = selectedPerGroup.get(group.key) ?? 0;
    return count === 0 ? false : count === group.items.length ? true : 'indeterminate';
  };

  const toggleGroupSelection = (items: AliasItem[], checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      items.forEach((item) => {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      });
      return next;
    });
  };

  const backButton = (
    <Button
      type="button"
      variant="outline"
      size="xs"
      className="h-[var(--console-action-height)] gap-1 px-2 text-[12px] max-sm:w-8 max-sm:px-0"
      onClick={event => {
        transition.capture(event);
        navigate(accountsPath);
      }}
      aria-label={`返回${listName}`}
    >
      <ArrowLeft className="size-3.5" strokeWidth={1.7} />
      <span className="hidden sm:inline">{listName}</span>
    </Button>
  );

  if (loading && !account) {
    const cachedAccount = api.peekAccount(accountId);
    return (
      <>
        <PageTopbar
          leading={backButton}
          title={cachedAccount ? formatAccountDisplay(cachedAccount) : '主号详情'}
        />
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div className="op-card-recessed space-y-3 p-5 xl:col-span-5">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="h-14 w-full" />
            </div>
            <div className="op-card space-y-3 p-5 xl:col-span-7">
              <Skeleton className="h-6 w-44" />
              <Skeleton className="h-14 w-full" />
            </div>
          </div>
          <div className="op-card space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-44 w-full" />
          </div>
        </div>
      </>
    );
  }

  if (!account) {
    return (
      <>
        <PageTopbar leading={backButton} title="主号详情" />
        <div className="op-card space-y-3 p-6 text-center">
          {detailError ? (
            <div role="alert" className="space-y-2 break-all text-[13px]">
              <p>主号详情加载失败 · {detailError}</p>
              <Button variant="outline" size="sm" onClick={() => void loadDetail()}>重试</Button>
            </div>
          ) : <p className="text-[13px] text-[var(--op-text-3)]">未找到该主号</p>}
          <Button variant="outline" size="sm" asChild>
            <Link to={accountsPath}>返回{listName}</Link>
          </Button>
        </div>
      </>
    );
  }

  const suffix = accountSuffix(account);
  const displayName = formatAccountDisplay(account);
  const identity = custom ? `@${suffix}` : account.email;
  const autoStatus = autoCreation ? autoCreationStatus(autoCreation) : null;
  const autoActive = isAutoCreationActive(autoCreation);
  const autoCompleted = Number(autoCreation?.completed_count || 0);
  const autoTarget = Number(autoCreation?.target_count || 0);
  const autoPct = autoTarget > 0 ? Math.min(100, Math.round((autoCompleted / autoTarget) * 100)) : 0;
  const autoLastSummary =
    !autoActive && autoCreation?.last_created_at
      ? `上次自动创建 ${formatShortTime(autoCreation.last_created_at)}${
          autoTarget > 0 && autoCompleted >= autoTarget
            ? `（已完成 ${autoCompleted}/${autoTarget}）`
            : ''
        }`
      : '按计划自动补充 iCloud 隐藏邮箱';
  const appleRegionLabel = appleSession?.region === 'cn' ? '中国大陆' : '全球';
  const allFilteredSelected = filtered.length > 0 && selectedItems.length === filtered.length;
  const someFilteredSelected = selectedIds.size > 0 && !allFilteredSelected;
  const allGroupsOpen = groups.length > 0 && groups.every((g) => openGroupKeys.has(g.key));
  const hasQuery = unreadOnly || Boolean(query.trim());
  const clearSearch = () => {
    setQuery('');
    setVisibleCounts({});
    document.getElementById('account-alias-search')?.focus();
  };
  const selectLabel = `${hasQuery ? '全选匹配的' : '全选'} ${filtered.length} 个${allGroupsOpen ? '' : '（含折叠组）'}`;
  const collapsedCount = groups.reduce((sum, group) => openGroupKeys.has(group.key)
    ? sum
    : sum + (selectedPerGroup.get(group.key) ?? 0), 0);
  const revealSelected = () => {
    const nextOpen = new Set<string>();
    const minVisible: Record<string, number> = {};
    let firstSelectedId: number | null = null;
    for (const group of groups) {
      let lastSelectedIndex = -1;
      for (let index = 0; index < group.items.length; index += 1) {
        const item = group.items[index];
        if (!selectedIds.has(item.id)) continue;
        if (firstSelectedId === null) firstSelectedId = item.id;
        lastSelectedIndex = index;
      }
      if (lastSelectedIndex >= 0) {
        nextOpen.add(group.key);
        minVisible[group.key] = lastSelectedIndex + 1;
      }
    }
    setOpenGroupKeys(nextOpen);
    setVisibleCounts((prev) => {
      const next: Record<string, number> = {};
      let changed = false;
      for (const [key, minimum] of Object.entries(minVisible)) {
        const base = prev[key] ?? INITIAL_VISIBLE_ALIAS_ROWS;
        const limit = Math.max(base, minimum);
        if (limit > INITIAL_VISIBLE_ALIAS_ROWS) next[key] = limit;
        if (limit !== base) changed = true;
      }
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(next);
      if (prevKeys.length !== nextKeys.length) changed = true;
      if (!changed) {
        for (const key of nextKeys) {
          if (prev[key] !== next[key]) {
            changed = true;
            break;
          }
        }
      }
      return changed ? next : prev;
    });
    pendingFocusIdRef.current = firstSelectedId;
  };
  const batchPct =
    batchProgress && batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  const rawVaultUnread = vaultUnread?.byAccount[accountId];
  const vaultAccountUnread =
    vaultUnread === null ? null : typeof rawVaultUnread === 'number' ? rawVaultUnread : 0;
  const totalUnread =
    vaultAccountUnread === null ? null : externalUnread + vaultAccountUnread;

  const syncState: { tone: StatusDotTone; label: string } =
    account.last_sync_status === 'ok'
      ? { tone: 'ok', label: '同步正常' }
      : account.last_sync_status === 'error'
        ? { tone: 'err', label: '同步异常' }
        : { tone: 'warn', label: '待同步' };

  const topbarBadge = !account.enabled ? (
    <StatusDot pill tone="muted" label="已停用" className="max-xl:hidden" />
  ) : (
    <StatusDot pill tone={syncState.tone} label={syncState.label} className="max-xl:hidden" />
  );

  return (
    <>
      <PageTopbar
        leading={backButton}
        title={displayName}
        badge={topbarBadge}
        actions={
          <>
            <ConsoleRefresh label="立即同步" text="同步" size="sm" busy={syncing}
              onClick={handleSync} className="hidden xl:inline-flex" />

            {!custom ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="hidden sm:inline-flex tabular-nums"
                  onClick={handleCreateAliasNow}
                  disabled={
                    !account.enabled ||
                    !appleAuthenticated ||
                    createNowBusy ||
                    createNowCooldown > 0
                  }
                  aria-label="自动创建 1 个隐藏邮箱"
                >
                  {createNowBusy ? (
                    <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                  ) : (
                    <Zap className="size-3.5" strokeWidth={1.7} />
                  )}
                  <span className="hidden xl:inline">
                    {createNowCooldown > 0 ? `${createNowCooldown}s` : '自动创建 1 个'}
                  </span>
                  <span className="xl:hidden">
                    {createNowCooldown > 0 ? `${createNowCooldown}s` : '自动创建'}
                  </span>
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="hidden xl:inline-flex"
                  {...modals.preload('alias')}
                  onClick={() => void modals.open('alias', 'topbar-alias-icloud')}
                  aria-busy={modals.slowTrigger === 'topbar-alias-icloud' || undefined}
                  aria-disabled={
                    modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-alias-icloud'
                      ? true
                      : undefined
                  }
                  aria-label="手动新建邮箱"
                >
                  {modals.slowTrigger === 'topbar-alias-icloud' ? (
                    <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                  ) : (
                    <Plus className="size-3.5" strokeWidth={1.7} />
                  )}
                  <span>{modals.slowTrigger === 'topbar-alias-icloud' ? '加载中…' : '手动创建'}</span>
                </Button>

                <Button
                  type="button"
                  size="sm"
                  className="max-sm:w-8 max-sm:px-0"
                  {...modals.preload('relay')}
                  onClick={() => void modals.open('relay', 'topbar-relay')}
                  aria-busy={modals.slowTrigger === 'topbar-relay' || undefined}
                  aria-disabled={
                    modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-relay'
                      ? true
                      : undefined
                  }
                  aria-label={maddyConnected ? 'Maddy 转发设置' : '接入 Maddy 转发'}
                >
                  {modals.slowTrigger === 'topbar-relay' ? (
                    <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                  ) : (
                    <Server className="size-3.5" strokeWidth={1.7} />
                  )}
                  <span className="hidden sm:inline">
                    {modals.slowTrigger === 'topbar-relay'
                      ? '加载中…'
                      : maddyConnected
                        ? 'Maddy 转发'
                        : '接入 Maddy'}
                  </span>
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                className="max-sm:w-8 max-sm:px-0"
                {...modals.preload('alias')}
                onClick={() => void modals.open('alias', 'topbar-alias-custom')}
                aria-busy={modals.slowTrigger === 'topbar-alias-custom' || undefined}
                aria-disabled={
                  modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-alias-custom'
                    ? true
                    : undefined
                }
                aria-label="新建隐私邮箱"
              >
                {modals.slowTrigger === 'topbar-alias-custom' ? (
                  <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                ) : (
                  <Plus className="size-3.5" strokeWidth={1.7} />
                )}
                <span className="hidden sm:inline">
                  {modals.slowTrigger === 'topbar-alias-custom' ? '加载中…' : '新建邮箱'}
                </span>
              </Button>
            )}

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="主号更多操作"
                  aria-busy={modals.slowTrigger === 'topbar-menu' || undefined}
                >
                  {modals.slowTrigger === 'topbar-menu' ? (
                    <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                  ) : (
                    <MoreHorizontal className="size-4" strokeWidth={1.7} />
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent {...menuProps} className="w-48">
                <DropdownMenuItem
                  className="xl:hidden"
                  onClick={handleSync}
                  disabled={syncing}
                >
                  <RefreshCw
                    className={`size-3.5 ${syncing ? 'animate-spin' : ''}`}
                    strokeWidth={1.7}
                  />
                  立即同步
                </DropdownMenuItem>
                {!custom ? (
                  <>
                    <DropdownMenuItem
                      className="sm:hidden"
                      onClick={handleCreateAliasNow}
                      disabled={
                        !account.enabled ||
                        !appleAuthenticated ||
                        createNowBusy ||
                        createNowCooldown > 0
                      }
                    >
                      <Zap className="size-3.5" strokeWidth={1.7} />
                      {createNowCooldown > 0
                        ? `自动创建 (${createNowCooldown}s)`
                        : '自动创建 1 个隐藏邮箱'}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="xl:hidden"
                      onSelect={() => {
                        pendingMenuModal.current = 'alias';
                      }}
                    >
                      <Plus className="size-3.5" strokeWidth={1.7} />
                      手动新建邮箱
                    </DropdownMenuItem>
                  </>
                ) : null}
                <DropdownMenuItem
                  onSelect={() => {
                    pendingMenuModal.current = 'account';
                  }}
                >
                  <Pencil className="size-3.5" strokeWidth={1.7} />
                  编辑主号
                </DropdownMenuItem>
                {!custom ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={openAppleDialog}>
                      <KeyRound className="size-3.5" strokeWidth={1.7} />
                      Apple 登录 / 2FA
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleSyncAppleAliases} disabled={syncingApple}>
                      <RefreshCw
                        className={`size-3.5 ${syncingApple ? 'animate-spin' : ''}`}
                        strokeWidth={1.7}
                      />
                      {syncingApple ? '拉取中…' : '拉取隐藏邮箱'}
                    </DropdownMenuItem>
                    {appleAuthenticated ? (
                      <DropdownMenuItem onClick={() => setAppleLogoutOpen(true)}>
                        <LogOut className="size-3.5" strokeWidth={1.7} />
                        退出 Apple 登录
                      </DropdownMenuItem>
                    ) : null}
                  </>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setDeleteAccountOpen(true)}
                >
                  <Trash2 className="size-3.5" strokeWidth={1.7} />
                  删除主号
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />

      <div className="mail-page account-page">
        {detailError && (
          <div role="alert" className="op-card flex flex-wrap items-center gap-2 break-all p-3 text-xs">
            <span>详情更新失败 · {detailError} · 上次成功于 {lastUpdate}</span>
            <Button variant="outline" size="xs" onClick={() => { void loadDetail(true); refreshUnreadNow(); }}>重试</Button>
          </div>
        )}
        {vaultError && (
          <div role="alert" className="op-card flex flex-wrap items-center gap-2 break-all p-3 text-xs">
            <span>自用收藏数量未知 · {vaultError}</span>
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                api.invalidateDirectory();
                void loadVaultCount();
              }}
            >
              重试
            </Button>
          </div>
        )}
        {mailHostState === 'error' && (
          <div role="alert" className="op-card flex flex-wrap items-center gap-2 p-3 text-xs">
            转发配置读取失败
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                api.invalidateDirectory();
                refreshMailHost();
              }}
            >
              重试
            </Button>
          </div>
        )}
        {/* Top 5:7 Asymmetric Command Deck */}
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          <section className="op-card console-lift acct-identity-card account-surface xl:col-span-5" {...handlers}>
            {light}
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                <div ref={transition.ref} className="flex min-w-0 max-w-full items-center gap-3">
                  <AccountMark name={displayName} custom={custom} />
                  <div className="min-w-0">
                    <h2 data-account-name="" className="text-[15px] font-semibold leading-snug tracking-[-0.01em] text-[var(--op-text-1)] [overflow-wrap:anywhere]">
                      {displayName}
                    </h2>
                    <p className="mt-0.5 text-[11.5px] text-[var(--op-text-3)] [overflow-wrap:anywhere]">
                      {custom ? '自建域名' : 'iCloud'} 主号 #{account.id}
                      {identity && identity !== displayName ? ` · ${identity}` : ''}
                    </p>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-7 shrink-0 gap-1 bg-[var(--op-sheet)] px-2 text-[11.5px]"
                  asChild
                >
                  <Link to={`/vault?account=${account.id}`}>
                    <Star className="size-3 text-[var(--op-status-warn)]" strokeWidth={1.7} />
                    <span className="tabular-nums">
                      自用收藏 · {vaultCount ?? '未知'}
                    </span>
                  </Link>
                </Button>
              </div>

              {/* Independent Enabled, Sync & Relay Status Strip */}
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusDot
                  pill
                  tone={account.enabled ? 'ok' : 'muted'}
                  label={account.enabled ? '主号已启用' : '主号已停用'}
                />
                {syncState.tone === 'err' && account.last_sync_error ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex cursor-help">
                        <StatusDot pill tone={syncState.tone} label={syncState.label} />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-[320px] break-all">
                      {account.last_sync_error}
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  <StatusDot pill tone={syncState.tone} label={syncState.label} />
                )}
                {!custom ? (
                  <StatusDot
                    pill
                    tone={relayStatus.tone}
                    label={relayStatus.label}
                  />
                ) : null}
              </div>

              {account.last_sync_error ? (
                <p className="mail-error-box">{account.last_sync_error}</p>
              ) : null}
            </div>

            <div
              className="grid grid-cols-2 min-[480px]:grid-cols-[1fr_1fr_1.25fr] gap-3 border-t pt-3.5 [&_.acct-metric-label]:text-[var(--op-text-2)]"
              style={{ borderColor: 'var(--op-border-subtle)' }}
            >
              <div className="min-w-0">
                <div className="acct-metric-label">
                  <Mail aria-hidden="true" />邮箱总数
                </div>
                <div className="mt-1 text-[20px] leading-tight font-semibold tracking-tight text-[var(--op-text-1)] tabular-nums">
                  {vaultCount === null ? '未知' : (
                    <>
                      {aliases.length + vaultCount}{' '}
                      <span className="text-[11.5px] font-normal text-[var(--op-text-3)]">个</span>
                    </>
                  )}
                  <span className="ml-1 inline-block text-[11px] font-normal text-[var(--op-text-3)]">含自用</span>
                </div>
              </div>

              <div className="min-w-0">
                <div className="acct-metric-label">
                  <Clock aria-hidden="true" />最近同步
                </div>
                <div className="mt-1 text-[13.5px] leading-tight font-semibold text-[var(--op-text-1)] tabular-nums">
                  {formatShortTime(account.last_synced_at)}
                </div>
              </div>

              <div className="min-w-0 max-[480px]:col-span-2">
                <div className="acct-metric-label">
                  {custom ? <Inbox aria-hidden="true" /> : <KeyRound aria-hidden="true" />}
                  {custom ? '收信通道' : 'Apple 会话'}
                </div>
                <div className="mt-1 text-[13px] leading-tight font-semibold text-[var(--op-text-1)]">
                  {custom ? (
                    <span className="block font-mono text-[12px] [overflow-wrap:anywhere]">
                      {account.imap_host || mailHost || 'Maddy IDLE'}
                    </span>
                  ) : (
                    <StatusDot
                      className="max-w-full [&>span:last-child]:truncate"
                      tone={appleAuthenticated ? 'ok' : 'muted'}
                      label={appleAuthenticated ? `已登录 · ${appleRegionLabel}` : '未登录'}
                    />
                  )}
                </div>
              </div>
            </div>

            <section className="account-unread space-y-2" aria-label="本主号未读概览">
              <div className="flex items-center justify-between text-xs text-[var(--op-text-3)]">
                <span>未读合计</span>
                <strong className="text-[var(--op-text-1)] tabular-nums" title={totalUnread === null ? undefined : `${totalUnread} 封未读`}>
                  {totalUnread === null ? '未知' : `${formatUnreadCount(totalUnread)} 封`}
                </strong>
              </div>
              <div className="mail-stat-row">
                <MailStatLink label="外部未读" value={externalUnread} art="unread" to={`/aliases?account=${account.id}&filter=unread`} />
                <MailStatLink label="自用未读" value={vaultAccountUnread ?? '—'} art="star" to={`/vault?account=${account.id}&unread=1`} />
              </div>
            </section>

            {!custom && appleAuthenticated && appleSession?.apple_id ? (
              <div
                className="flex items-center justify-between gap-2 rounded-[8px] border px-2.5 py-1.5 text-[11.5px]"
                style={{
                  backgroundColor: 'var(--op-sheet)',
                  borderColor: 'var(--op-border-subtle)',
                }}
              >
                <span className="shrink-0 text-[var(--op-text-3)]">Apple 登录账号</span>
                <span
                  className="min-w-0 truncate font-mono font-medium text-[var(--op-text-1)]"
                  title={appleSession.apple_id}
                >
                  {appleSession.apple_id}
                </span>
              </div>
            ) : null}

            {!custom ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
                style={{ borderColor: 'var(--op-border-subtle)' }}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 bg-[var(--op-sheet)] text-[11.5px]"
                    onClick={openAppleDialog}
                  >
                    <KeyRound className="size-3" strokeWidth={1.7} />
                    Apple 登录 / 2FA
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 bg-[var(--op-sheet)] text-[11.5px]"
                    onClick={handleSyncAppleAliases}
                    disabled={syncingApple}
                  >
                    <RefreshCw
                      className={`size-3 ${syncingApple ? 'animate-spin' : ''}`}
                      strokeWidth={1.7}
                    />
                    同步隐私邮箱
                  </Button>
                  {appleAuthenticated ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="h-7 text-[11.5px] text-[var(--op-text-3)]"
                      onClick={() => setAppleLogoutOpen(true)}
                    >
                      <LogOut className="size-3" strokeWidth={1.7} />
                      退出
                    </Button>
                  ) : null}
                </div>
                {appleAuthenticated && appleSession?.expires_at ? (
                  <span className="text-[11px] text-[var(--op-text-3)] tabular-nums">
                    到期 {formatShortTime(appleSession.expires_at)}
                  </span>
                ) : null}
              </div>
            ) : (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
                style={{ borderColor: 'var(--op-border-subtle)' }}
              >
                <SyncStatusBadge
                  enabled={account.enabled}
                  status={account.last_sync_status}
                  error={account.last_sync_error}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-7 bg-[var(--op-sheet)] text-[11.5px]"
                  {...modals.preload('account')}
                  onClick={() => void modals.open('account', 'card-edit')}
                  aria-busy={modals.slowTrigger === 'card-edit' || undefined}
                  aria-disabled={
                    modals.slowTrigger !== null && modals.slowTrigger !== 'card-edit'
                      ? true
                      : undefined
                  }
                >
                  {modals.slowTrigger === 'card-edit' ? (
                    <Loader2 className="size-3 motion-safe:animate-spin" strokeWidth={1.7} />
                  ) : (
                    <Pencil className="size-3" strokeWidth={1.7} />
                  )}
                  {modals.slowTrigger === 'card-edit' ? '加载中…' : '编辑主号配置'}
                </Button>
              </div>
            )}
          </section>

          {/* Right 7 Cols: Elevated Engine Cabin */}
          <section className="op-card console-lift acct-engine-card xl:col-span-7">
            {!custom ? (
              <>
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                        自动创建邮箱
                      </h2>
                      <p className="mt-0.5 text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                        {autoActive && autoCreation
                          ? `后台防限流队列 · 下次执行 ${formatShortTime(
                              autoCreation.next_run_at || autoCreation.planned_at
                            )}`
                          : autoLastSummary}
                      </p>
                    </div>
                    {autoStatus ? (
                      <StatusDot pill tone={autoStatus.tone} label={autoStatus.label} />
                    ) : null}
                  </div>

                  {autoActive && autoCreation ? (
                    <div className="space-y-2.5">
                      {autoTarget > 0 ? (
                        <div className="flex items-center gap-3">
                          <Progress
                            className="h-[5px] flex-1"
                            value={autoPct}
                            aria-label="自动创建隐私邮箱进度"
                          />
                          <span className="shrink-0 font-mono text-[12px] font-semibold text-[var(--op-text-1)] tabular-nums">
                            {autoPct}%
                          </span>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                        <span>
                          已完成{' '}
                          <strong className="font-semibold text-[var(--op-text-1)]">
                            {autoCompleted} / {autoTarget}
                          </strong>
                        </span>
                        {autoCreation.last_attempted_at ? (
                          <span>最近尝试 {formatShortTime(autoCreation.last_attempted_at)}</span>
                        ) : null}
                        {autoCreation.last_created_at ? (
                          <span>最近创建 {formatShortTime(autoCreation.last_created_at)}</span>
                        ) : null}
                        {autoCreation.planned_times?.length ? (
                          <span className="truncate">
                            计划：{autoCreation.planned_times.map((t) => formatShortTime(t)).join('、')}
                          </span>
                        ) : null}
                      </div>

                      {autoCreation.last_error ? (
                        <p className="mail-error-box">最近错误：{autoCreation.last_error}</p>
                      ) : null}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-[12px] leading-relaxed text-[var(--op-text-2)]">
                        当前没有自动创建任务。填写目标数量启动队列，或
                        <span className="sm:hidden">打开「主号更多操作」，选择「自动创建 1 个隐藏邮箱」。</span>
                        <span className="hidden sm:inline">点击顶栏「自动创建」。</span>
                      </p>
                      {autoCreation?.last_error ? (
                        <p className="mail-error-box">最近错误：{autoCreation.last_error}</p>
                      ) : null}
                    </div>
                  )}
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-2.5 border-t pt-3"
                  style={{ borderColor: 'var(--op-border-subtle)' }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor="auto-target-count"
                      className="whitespace-nowrap text-[12px] font-medium text-[var(--op-text-2)]"
                    >
                      目标数量
                    </label>
                    <Input
                      id="auto-target-count"
                      type="number"
                      min={1}
                      max={1000}
                      value={autoTargetCount}
                      onChange={(e) => setAutoTargetCount(e.target.value)}
                      className="h-8 w-20 text-[12.5px] tabular-nums"
                    />
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 px-3 text-[12.5px]"
                      onClick={() => handleAutoCreation(true)}
                      disabled={autoBusy || !account.enabled}
                    >
                      {autoBusy ? (
                        <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                      ) : (
                        <Plus className="size-3.5" strokeWidth={1.7} />
                      )}
                      {autoActive ? '更新任务' : '启动任务'}
                    </Button>
                    {autoActive ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 px-3 text-[12.5px]"
                        onClick={() => handleAutoCreation(false)}
                        disabled={autoBusy}
                      >
                        停止任务
                      </Button>
                    ) : null}
                  </div>

                  <span className="text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                    {autoCreation?.last_created_at && autoTarget > 0 && autoCompleted >= autoTarget
                      ? `上次完成：${autoCompleted} / ${autoTarget}`
                      : autoCreation?.last_created_at
                        ? `最近创建：${formatShortTime(autoCreation.last_created_at)}`
                        : '范围 1–1000'}
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                        批量生成邮箱
                      </h2>
                      <p className="mt-1 text-[12px] leading-relaxed text-[var(--op-text-2)] [overflow-wrap:anywhere]">
                        使用 8–12 位随机字母和数字作为前缀，后缀为 <span className="font-mono">@{suffix}</span>，不使用 iCloud 规则。
                      </p>
                    </div>
                    <StatusDot
                      pill
                      tone={account.enabled ? 'ok' : 'muted'}
                      label={account.enabled ? '自建规则就绪' : '主号已停用'}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3 border-y border-[var(--op-border-subtle)] py-3.5 sm:grid-cols-3">
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--op-text-3)]">域名后缀</div>
                      <div className="mt-0.5 truncate font-mono text-[12.5px] font-semibold text-[var(--op-text-1)]">
                        @{suffix}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--op-text-3)]">中转收信</div>
                      <div className="mt-0.5 truncate font-mono text-[12.5px] font-semibold text-[var(--op-text-1)]">
                        {account.imap_host || mailHost || 'Maddy IDLE'}
                      </div>
                    </div>
                    <div className="min-w-0 max-sm:col-span-2">
                      <div className="text-[11px] text-[var(--op-text-3)]">自用收藏</div>
                      <div className="mt-0.5 text-[12.5px] font-semibold text-[var(--op-text-1)] tabular-nums">
                        {vaultCount === null ? '未知' : `${vaultCount} 个`}
                      </div>
                    </div>
                  </div>
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-2.5 border-t pt-3"
                  style={{ borderColor: 'var(--op-border-subtle)' }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <BatchQuantity id="random-alias-count" value={randomCount} onChange={setRandomCount} />
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 px-3 text-[12.5px]"
                      onClick={() => setReviewRandom(true)}
                      disabled={!account.enabled || randomBusy || !amount}
                    >
                      {randomBusy ? (
                        <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                      ) : (
                        <Plus className="size-3.5" strokeWidth={1.7} />
                      )}
                      {amount ? `生成 ${amount} 个邮箱` : '请输入 1–1000 的整数'}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 px-3 text-[12.5px]"
                      {...modals.preload('alias')}
                      onClick={() => void modals.open('alias', 'engine-alias')}
                      aria-busy={modals.slowTrigger === 'engine-alias' || undefined}
                      aria-disabled={
                        modals.slowTrigger !== null && modals.slowTrigger !== 'engine-alias'
                          ? true
                          : undefined
                      }
                    >
                      {modals.slowTrigger === 'engine-alias' ? (
                        <>
                          <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                          加载中…
                        </>
                      ) : (
                        '手动填写地址'
                      )}
                    </Button>
                  </div>
                  <span className="text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                    单次 1–1000 个
                  </span>
                </div>
              </>
            )}
          </section>
        </div>

        <section className="op-card account-mail-list overflow-hidden">
          <div className="op-toolbar-strip space-y-2.5">
            <MailboxListToolbar
              title="外部邮箱"
              count={aliases.length}
              unread={unreadMailboxes}
              unreadOnly={unreadOnly}
              onUnreadChange={next => { setVisibleCounts({}); setUnreadOnly(next); }}
              controls="alias-date-directories"
              headingAction={groups.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="px-2 text-xs text-[var(--op-text-2)]"
                  aria-controls="alias-date-directories"
                  onClick={() => {
                    setOpenGroupKeys(allGroupsOpen ? new Set() : new Set(groups.map(g => g.key)));
                    if (allGroupsOpen) setVisibleCounts({});
                  }}
                >
                  {allGroupsOpen ? '全部折叠' : '全部展开'}
                </Button>
              ) : null}
            >
              <ConsoleSearch
                id="account-alias-search"
                label="搜索本主号的外部邮箱地址或标签"
                value={query}
                onClear={clearSearch}
                placeholder="搜索邮箱或标签"
                onChange={nextQuery => {
                  if (Boolean(nextQuery.trim()) !== Boolean(query.trim())) setVisibleCounts({});
                  setQuery(nextQuery);
                }}
              />
              {filtered.length > 0 && (
                <label className="flex h-[var(--console-control-height)] shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] border border-[var(--op-border)] bg-[var(--op-sheet)] px-2.5 text-xs text-[var(--op-text-2)] select-none"
                  title={selectLabel}>
                  <Checkbox
                    checked={allFilteredSelected ? true : someFilteredSelected ? 'indeterminate' : false}
                    onCheckedChange={v => setSelectedIds(v === true ? new Set(filteredIds) : new Set())}
                    aria-label={selectLabel}
                    disabled={batchBusy}
                  />
                  <span className="whitespace-nowrap tabular-nums">全选 {filtered.length}</span>
                </label>
              )}
            </MailboxListToolbar>

            {batchProgress ? (
              <div className="space-y-1.5">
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

          {/* Seamless Inline Batch Action Bar */}
          {selectedIds.size > 0 ? (
            <div className="mail-batch-bar" role="region" aria-label="批量操作">
              <div className="mail-batch-bar__left">
                <span className="mail-batch-bar__info" role="status">已选 {selectedItems.length} 个{collapsedCount > 0 ? `，含折叠组 ${collapsedCount} 个` : ''}</span>
                <Button type="button" variant="ghost" size="xs" onClick={revealSelected}>查看已选</Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedIds(new Set())}
                  disabled={batchBusy}
                >
                  取消选择
                </Button>
              </div>
              <div className="mail-batch-bar__actions" key={selectionKey}>
                <InlineCopyButton
                  variant="outline"
                  className="tabular-nums"
                  resolveValue={() => prepareBatchLinks('otp')}
                  onBusyChange={setBatchBusy}
                  label={`复制取码 (${selectedIds.size})`}
                  text={`复制取码 (${selectedIds.size})`}
                  disabled={batchBusy}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="tabular-nums"
                  onClick={() => prepareBatchLinks('otp', true)}
                  disabled={batchBusy}
                >
                  <Download className="size-3.5" strokeWidth={1.7} />
                  导出 TXT
                </Button>
                <InlineCopyButton
                  variant="outline"
                  className="tabular-nums"
                  resolveValue={() => prepareBatchLinks('view')}
                  onBusyChange={setBatchBusy}
                  label={`复制查看链接 (${selectedIds.size})`}
                  text={`复制查看链接 (${selectedIds.size})`}
                  disabled={batchBusy}
                />
                {imapEligible.length > 0 ? (
                  <InlineCopyButton
                    variant="outline"
                    className="tabular-nums"
                    resolveValue={getBatchImapValue}
                    onBusyChange={setBatchBusy}
                    label={`复制 IMAP (${imapEligible.length})`}
                    text={`复制 IMAP (${imapEligible.length})`}
                    disabled={batchBusy}
                  />
                ) : null}
                <Button
                  type="button"
                  variant="destructive"
                  size="xs"
                  className="tabular-nums"
                  onClick={() => setBatchDeleteOpen(true)}
                  disabled={batchBusy}
                >
                  <Trash2 className="size-3.5" strokeWidth={1.7} />
                  删除选中 ({selectedIds.size})
                </Button>
              </div>
            </div>
          ) : null}

          {/* Date-Grouped Collapsible Table Directories Inside Single Card */}
          <div id="alias-date-directories" ref={directoryPanel}>
            <ListHoverPill selector=".acct-group-head" />
            {filtered.length === 0 ? (
              <div className="flex flex-col items-center gap-3 px-4 py-10 text-center sm:py-12">
                <span className="grid size-12 place-items-center rounded-[14px] border border-[var(--op-border)] bg-[var(--op-recessed)] text-[var(--op-text-2)]" aria-hidden="true">
                  {hasQuery ? <Search className="size-5" /> : <MailOpen className="size-6" strokeWidth={1.65} />}
                </span>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-[var(--op-text-1)]">
                    {hasQuery ? '未找到匹配的邮箱' : '当前主号暂无外部邮箱'}
                  </h3>
                  <p className="text-xs leading-relaxed text-[var(--op-text-2)]">
                    {hasQuery
                      ? '试试其他邮箱地址或标签，或清空筛选查看全部外部邮箱。'
                      : custom
                        ? '可自定义邮箱前缀，也可以一次生成多个随机地址。'
                        : '新建外部邮箱后，可在这里按日期查看和管理。'}
                  </p>
                </div>
                {hasQuery ? (
                  <Button type="button" variant="outline" size="sm" onClick={() => { setUnreadOnly(false); clearSearch(); }}>
                    清空筛选
                  </Button>
                ) : (
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      {...modals.preload('alias')}
                      onClick={() => void modals.open('alias', 'empty-alias')}
                      aria-busy={modals.slowTrigger === 'empty-alias' || undefined}
                      aria-disabled={
                        modals.slowTrigger !== null && modals.slowTrigger !== 'empty-alias'
                          ? true
                          : undefined
                      }
                    >
                      {modals.slowTrigger === 'empty-alias' ? (
                        <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                      ) : (
                        <Plus aria-hidden="true" />
                      )}
                      {modals.slowTrigger === 'empty-alias' ? '加载中…' : '新建邮箱'}
                    </Button>
                    {custom && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!account.enabled || randomBusy}
                        onClick={() => document.getElementById('random-alias-count')?.focus()}
                      >
                        <Mails aria-hidden="true" />批量生成
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              directories.map(({ group, open, rows }, groupIdx) => {
                const groupChecked = groupSelectionState(group);
                return (
                  <div
                    key={group.key}
                    className={groupIdx > 0 ? 'border-t' : undefined}
                    style={groupIdx > 0 ? { borderColor: 'var(--op-border-subtle)' } : undefined}
                  >
                    <div className="acct-group-head">
                      <Button
                        type="button"
                        variant="ghost"
                        aria-expanded={open}
                        aria-controls={`alias-date-group-${group.key}`}
                        onClick={() => toggleGroup(group.key)}
                        className="h-auto min-w-0 flex-1 justify-start gap-2 px-0.5 py-0.5 text-left hover:bg-transparent"
                      >
                        <ChevronRight
                          className="console-disclosure size-4 shrink-0 text-[var(--op-text-3)]"
                          strokeWidth={1.7}
                        />
                        <Calendar
                          className="size-3.5 shrink-0 text-[var(--op-text-3)] max-[419px]:hidden"
                          strokeWidth={1.7}
                        />
                        <span className="truncate text-[13px] font-semibold text-[var(--op-text-1)]">
                          <span className="max-[419px]:hidden">{group.label}</span>
                          <span className="min-[420px]:hidden">{group.key === 'unknown' ? '无创建日期' : group.key}</span>
                        </span>
                        <span className="op-count-badge">{group.items.length}</span>
                      </Button>

                      <label className="flex shrink-0 cursor-pointer items-center gap-2 text-[12px] text-[var(--op-text-3)] select-none">
                        <Checkbox
                          checked={groupChecked}
                          disabled={batchBusy}
                          onCheckedChange={(v) => toggleGroupSelection(group.items, v === true)}
                          aria-label={`全选 ${group.label}`}
                        />
                        <span>全选</span>
                      </label>
                    </div>

                    <div
                      id={`alias-date-group-${group.key}`}
                      hidden={!open}
                      className="border-t"
                      style={{ borderColor: 'var(--op-border-subtle)' }}
                    >
                      {open ? (
                        <>
                          <Table className="mail-table" data-imap={hasImap || undefined} aria-label={group.label}>
                            <TableHeader ref={firstOpen?.group === group ? headerRef : undefined}>
                              <TableRow>
                                <TableHead className="mail-col-check w-11 pl-4 sm:pl-5">
                                  <span className="sr-only">选择</span>
                                </TableHead>
                                <TableHead className="mail-col-address">邮箱地址</TableHead>
                                <TableHead className="mail-col-note">标签</TableHead>
                                <TableHead className="mail-col-latest">最新来信</TableHead>
                                <TableHead className="mail-col-status">同步状态</TableHead>
                                <TableHead className="mail-col-enabled w-16">启用</TableHead>
                                <TableHead className="mail-col-actions pr-4 text-right sm:pr-5">
                                  操作
                                </TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {rows.map((item, rowIndex) => {
                                const expanded = expandedAliasId === item.id;
                                const closing = exits.find(row => row.id === item.id);
                                return (
                                  <Fragment key={item.id}>
                                    <AccountAliasRow
                                      item={item}
                                      unread={getUnread(item)}
                                      expanded={expanded}
                                      onTogglePreview={toggleLatestPreview}
                                      checked={selectedIds.has(item.id)}
                                      batchBusy={batchBusy}
                                      rowIndex={rowIndex}
                                      groupKey={group.key}
                                      groupTotal={group.items.length}
                                      onToggle={toggleOne}
                                      onOpenInbox={openInbox}
                                      onCopy={copyWithFeedback}
                                      onToggleEnabled={handleToggleEnabled}
                                      onSelectLabel={setLabelTarget}
                                      onSelectVault={setVaultTarget}
                                      onSelectDelete={setDeleteAliasTarget}
                                      onRotate={handleRotate}
                                      onCopyMenuLink={copyMenuLink}
                                      onGetLinkCopyValue={getLinkCopyValue}
                                      onRowKeyDown={handleRowKeyDown}
                                    />
                                    {expanded ? (
                                      <LatestMailPreview
                                        key={item.address}
                                        address={item.address}
                                        aliasId={item.id}
                                        colSpan={colSpan}
                                        openingHeight={openingHeight}
                                        reducedMotion={reducedMotion}
                                        inboxOpen={Boolean(
                                          inboxTarget && !inboxTarget.isVaulted &&
                                          inboxTarget.address.trim().toLowerCase() === item.address.trim().toLowerCase()
                                        )}
                                        onOpen={messageId => openInbox(item.address, false, messageId)}
                                        onClose={dismissPreview}
                                      />
                                    ) : closing ? (
                                      <ClosingPreviewRow
                                        colSpan={colSpan}
                                        rowId={item.id}
                                        height={closing.height}
                                        reducedMotion={reducedMotion}
                                        onFinish={finishClosing}
                                      />
                                    ) : null}
                                  </Fragment>
                                );
                              })}
                            </TableBody>
                          </Table>
                          {rows.length < group.items.length ? (
                            <div
                              data-alias-reveal={group.key}
                              aria-hidden="true"
                              style={{ height: 1, marginTop: -1, pointerEvents: 'none' }}
                            />
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {modals.slowTrigger && (
          <span role="status" className="sr-only">
            正在加载弹窗…
          </span>
        )}

        {modals.loaded.account && (
          <modals.loaded.account
            open={modals.openKey === 'account'}
            editing={account}
            onOpenChange={(open) => modals.onOpenChange('account', open)}
            onSuccess={() => loadDetail(true)}
          />
        )}

        {modals.loaded.alias && (
          <modals.loaded.alias
            open={modals.openKey === 'alias'}
            accounts={singleAccountList}
            fixedAccountId={account.id}
            onOpenChange={(open) => modals.onOpenChange('alias', open)}
            onSuccess={() => loadDetail(true)}
          />
        )}

        {rotation && (
          <RotateCredentialDialog
            target={rotation}
            onClose={() => setRotation(null)}
            onRotated={() => loadDetail(true)}
          />
        )}

        <NoteModal
          open={Boolean(vaultTarget)}
          onOpenChange={(o) => !o && setVaultTarget(null)}
          title="移入自用收藏"
          address={vaultTarget?.address || ''}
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
          open={reviewRandom && Boolean(amount)}
          onOpenChange={setReviewRandom}
          title="核对随机生成任务"
          description={`主号 #${account.id} · @${suffix} · ${amount} 个邮箱。提交后由服务器分配地址，可在任务中心查看结果。`}
          confirmLabel={`确认生成 ${amount} 个邮箱`}
          loading={randomBusy}
          onConfirm={async () => {
            await handleRandomGenerate();
            setReviewRandom(false);
          }}
        />

        <ConfirmDialog
          open={deleteAccountOpen}
          onOpenChange={setDeleteAccountOpen}
          title="删除主号"
          description={`确定删除 ${formatAccountDisplay(account)} 及其全部外部数据吗？\n若该主号下有「自用收藏」邮箱，系统会自动拦截。`}
          confirmLabel="删除主号"
          destructive
          onConfirm={handleDeleteAccount}
        />

        <ConfirmDialog
          open={Boolean(deleteAliasTarget)}
          onOpenChange={(o) => !o && setDeleteAliasTarget(null)}
          title="删除隐私邮箱"
          description={`确定永久删除 ${deleteAliasTarget?.address || ''} 吗？`}
          confirmLabel="删除"
          destructive
          onConfirm={handleDeleteAlias}
        />

        <ConfirmDialog
          open={batchDeleteOpen && selectedItems.length > 0}
          onOpenChange={setBatchDeleteOpen}
          title={`批量删除 ${selectedItems.length} 个外部邮箱`}
          description={`主号：${formatAccountDisplay(account)}\n将永久删除${hasQuery ? '筛选结果中' : '本主号下'}选中的 ${selectedItems.length} 个外部邮箱及邮件记录，其中折叠组内有 ${collapsedCount} 个。操作不可恢复。`}
          confirmLabel="确认删除"
          destructive
          loading={batchBusy}
          onConfirm={handleBatchDelete}
        />

        <ConfirmDialog
          open={appleLogoutOpen}
          onOpenChange={setAppleLogoutOpen}
          title="退出 Apple 登录"
          description={`确定退出当前 Apple 隐藏邮箱管理会话吗？\n${appleSession?.apple_id || account.email}`}
          confirmLabel="退出登录"
          destructive
          onConfirm={handleAppleLogout}
        />

        {modals.loaded.relay && (
          <modals.loaded.relay
            open={modals.openKey === 'relay'}
            accountId={account.id}
            accountEmail={account.email}
            boundTarget={maddyConnected ? account.imap_username || '已配置' : undefined}
            onOpenChange={(open) => modals.onOpenChange('relay', open)}
            onBound={() => {
              refreshMailHost();
              loadDetail(true);
            }}
          />
        )}

        <Dialog
          open={appleOpen}
          onOpenChange={(open) => {
            if (open) openAppleDialog();
            else closeAppleDialog();
          }}
        >
          <DialogContent className="sm:max-w-[440px]">
            <DialogHeader>
              <DialogTitle>
                {appleStep === 'password' ? '登录 Apple 账户' : '输入双重认证验证码'}
              </DialogTitle>
              <DialogDescription>
                {appleStep === 'password'
                  ? `为 ${account.email} 建立 Apple 隐藏邮箱管理会话。`
                  : `请输入发送到受信任设备的 6 位验证码（${appleId || appleSession?.apple_id || account.email}）。`}
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={handleAppleSubmit} className="space-y-3">
              {appleStep === 'password' ? (
                <>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="apple-id"
                      className="text-xs font-medium text-[var(--op-text-2)]"
                    >
                      Apple ID
                    </label>
                    <Input
                      id="apple-id"
                      disabled={appleBusy}
                      value={appleId}
                      onChange={(e) => setAppleId(e.target.value)}
                      placeholder="name@example.com"
                      autoComplete="username"
                      style={{ fontFamily: 'var(--ds-font-prose)' }}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-[var(--op-text-2)]">
                      Apple 服务区域
                    </span>
                    <div>
                      <JellyRadio
                        compact
                        ariaLabel="Apple 服务区域"
                        disabled={appleBusy}
                        value={appleRegion}
                        onChange={(v: string | number) =>
                          setAppleRegion(v === 'cn' ? 'cn' : 'global')
                        }
                        items={[
                          { value: 'global', label: '全球' },
                          { value: 'cn', label: '中国大陆' },
                        ]}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="apple-id-password"
                      className="text-xs font-medium text-[var(--op-text-2)]"
                    >
                      Apple 账户密码
                    </label>
                    <Input
                      id="apple-id-password"
                      disabled={appleBusy}
                      type="password"
                      value={applePassword}
                      onChange={(e) => setApplePassword(e.target.value)}
                      placeholder="请输入 Apple ID 密码"
                      autoComplete="current-password"
                    />
                  </div>
                </>
              ) : (
                <div className="space-y-1.5">
                  <label
                    htmlFor="apple-2fa-code"
                    className="text-xs font-medium text-[var(--op-text-2)]"
                  >
                    6 位双重认证验证码
                  </label>
                  <Input
                    id="apple-2fa-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    disabled={appleBusy}
                    value={appleCode}
                    onChange={(e) => setAppleCode(e.target.value)}
                    placeholder="6 位验证码"
                    maxLength={8}
                    className="tabular-nums"
                    autoFocus
                  />
                </div>
              )}
              <DialogFooter>
                {appleStep === 'verify' ? (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setAppleStep('password');
                      setAppleCode('');
                    }}
                    disabled={appleBusy}
                  >
                    返回上一步
                  </Button>
                ) : null}
                <Button type="button" variant="outline" onClick={closeAppleDialog}>
                  取消
                </Button>
                <Button type="submit" disabled={appleBusy}>
                  {appleStep === 'password' ? '下一步' : '提交验证'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    </>
  );
}
