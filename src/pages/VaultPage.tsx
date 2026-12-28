import { SlidingSegments } from '@/components/SlidingSegments';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ChevronDown,
  Copy,
  Link2,
  MailOpen,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Eye, EyeOff } from 'lucide';
import MorphIcon from '@/components/MorphIcon';
import { ClosingPreviewRow, LatestMailPreview } from '@/components/LatestMailPreview';
import { shouldToggleMailPreview, useMailPreviewRows } from '@/components/useMailPreviewRows';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import './mail-layout.css';
import './vault-unread.css';
import { accountDotStyle } from './accountDotStyle';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { InlineCopyButton } from '../components/InlineCopyButton';
import { StatusDot } from '../components/MailBadges';
import { useUnreadPreviewWarmup } from '../components/useUnreadPreviewWarmup';
import { NoteModal } from '../components/NoteModal';
import { VaultFolderMark } from '../components/VaultFolderMark';
import { useAuthCore, useMailRefresh, useVaultUnread } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import type { VaultItem } from '../lib/types';

type GroupMode = 'note' | 'account';

interface ActiveCategory {
  mode: 'all' | 'note' | 'account';
  key: string;
  title: string;
}

interface FolderEntry {
  key: string;
  title: string;
  preview: string;
  count: number;
  unread: number;
  empty: boolean;
}

const ALL_CATEGORY: ActiveCategory = {
  mode: 'all',
  key: 'all',
  title: '全部自用',
};

const VAULT_CATEGORY_PANEL_ID = 'vault-category-panel';

interface BatchProgress {
  label: string;
  completed: number;
  total: number;
}

function matchesVaultQuery(it: VaultItem, q: string): boolean {
  if (!q) return true;
  return (
    it.address.toLowerCase().includes(q) ||
    (it.note || '').toLowerCase().includes(q) ||
    (it.account_name || '').toLowerCase().includes(q) ||
    (it.account_email || '').toLowerCase().includes(q) ||
    (it.label || '').toLowerCase().includes(q)
  );
}

// byAlias is the realtime override; a missing key means unknown, so keep the vault row value.
function vaultItemUnread(it: VaultItem, byAlias?: Record<number, number>): number {
  const live = byAlias?.[it.alias_id];
  const value = typeof live === 'number' && Number.isFinite(live) ? live : it.unread;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

// Keep empty notes in their own namespace so a literal note cannot collide with them.
const warmupAliasId = (item: VaultItem) => item.alias_id;
const EMPTY_NOTE_KEY = 'empty:';
const NOTE_KEY_PREFIX = 'note:';
function vaultNoteKey(note: string | undefined): string {
  const raw = (note || '').trim();
  return raw ? `${NOTE_KEY_PREFIX}${raw.toLowerCase()}` : EMPTY_NOTE_KEY;
}

export function VaultPage() {
  const {
    openInbox, copyWithFeedback, refreshUnread, publishVaultUnread, inboxTarget, authenticated, sessionGen,
  } = useAuthCore();
  const vaultUnread = useVaultUnread();
  const byAlias = vaultUnread?.byAlias;
  const reducedMotion = usePrefersReducedMotion();
  const vaultSeq = useRef(0);
  const wasViewingVault = useRef(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const accountParam = searchParams.get('account');
  const unreadOnly = searchParams.get('unread') === '1';
  const prevAccountParamRef = useRef<string | null>(accountParam);
  const suppressNextResetRef = useRef(false);
  const [items, setItems] = useState<VaultItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const [groupMode, setGroupMode] = useState<GroupMode>(() => (accountParam ? 'account' : 'note'));
  const [selectedCategory, setSelectedCategory] = useState<ActiveCategory>(() =>
    accountParam
      ? { mode: 'account', key: accountParam, title: `主号 #${accountParam}` }
      : ALL_CATEGORY
  );
  const [queryInput, setQueryInput] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const [noteTarget, setNoteTarget] = useState<VaultItem | null>(null);
  const [unvaultTarget, setUnvaultTarget] = useState<VaultItem | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<VaultItem | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<number> | null>(null);
  const busyBatch = deletingIds !== null;
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);

  const loadVault = useCallback(async (silent = false) => {
    const seq = ++vaultSeq.current;
    if (!silent) setLoading(true);
    try {
      const res = await api.listVault();
      if (seq !== vaultSeq.current) return;
      const list = Array.isArray(res.items) ? res.items : null;
      const total = typeof res.total_vault_count === 'number' && Number.isFinite(res.total_vault_count)
        ? res.total_vault_count
        : undefined;
      // api.listVault() here is always the unfiltered full list; never publish a malformed/empty partial response.
      if (!list || (list.length === 0 && (total ?? 0) > 0)) {
        throw new Error('自用收藏列表数据不完整');
      }
      setItems(list);
      publishVaultUnread(list, total);
      setLoadError('');
    } catch (err) {
      if (seq !== vaultSeq.current) return;
      const msg = err instanceof Error ? err.message : '加载自用收藏失败';
      setLoadError(msg);
      if (!silent) toast.error(msg);
    } finally {
      if (seq === vaultSeq.current) setLoading(false);
    }
  }, [publishVaultUnread]);

  useEffect(() => {
    loadVault(false);
    return () => { vaultSeq.current++; };
  }, [loadVault]);

  useMailRefresh(loadVault);
  useEffect(() => {
    if (wasViewingVault.current && !inboxTarget) loadVault(true);
    wasViewingVault.current = Boolean(inboxTarget?.isVaulted);
  }, [inboxTarget, loadVault]);

  useLayoutEffect(() => {
    const prevAccountParam = prevAccountParamRef.current;
    if (accountParam) {
      if (!suppressNextResetRef.current) {
        const match = items.find((it) => String(it.account_id) === accountParam);
        const title = match
          ? match.account_name || match.account_email || `主号 #${accountParam}`
          : `主号 #${accountParam}`;
        setGroupMode('account');
        setSelectedCategory((prev) => {
          if (prev.mode === 'account' && prev.key === accountParam && prev.title === title) return prev;
          return { mode: 'account', key: accountParam, title };
        });
      }
    } else if (prevAccountParam) {
      if (suppressNextResetRef.current) {
        suppressNextResetRef.current = false;
      } else {
        setSelectedCategory(ALL_CATEGORY);
        setSelectedIds(new Set());
      }
    } else {
      suppressNextResetRef.current = false;
    }
    prevAccountParamRef.current = accountParam;
  }, [accountParam, items]);

  const categories = useMemo<FolderEntry[]>(() => {
    if (groupMode === 'note') {
      const map = new Map<
        string,
        {
          key: string; title: string; count: number; unread: number; empty: boolean; samples: Set<string>;
        }
      >();
      for (const it of items) {
        const raw = (it.note || '').trim();
        const isEmpty = !raw;
        const key = vaultNoteKey(it.note);
        const sample = (it.label || it.account_name || it.account_email || '').trim();
        const unread = vaultItemUnread(it, byAlias);
        const ex = map.get(key);
        if (ex) {
          ex.count += 1;
          ex.unread += unread;
          if (sample && ex.samples.size < 3) ex.samples.add(sample);
        } else {
          const samples = new Set<string>();
          if (sample) samples.add(sample);
          map.set(key, {
            key,
            title: isEmpty ? '未分类' : raw,
            count: 1,
            unread,
            empty: isEmpty,
            samples,
          });
        }
      }
      return Array.from(map.values())
        .sort((a, b) => {
          if (a.empty !== b.empty) return a.empty ? 1 : -1;
          if (b.count !== a.count) return b.count - a.count;
          return a.title.localeCompare(b.title);
        })
        .map((entry) => ({
          key: entry.key,
          title: entry.title,
          count: entry.count,
          unread: entry.unread,
          empty: entry.empty,
          preview:
            entry.samples.size > 0
              ? Array.from(entry.samples).join(' / ')
              : entry.empty
                ? '尚未填写用途备注'
                : '按用途备注归类',
        }));
    }

    const map = new Map<
      string,
      {
        key: string; title: string; count: number; unread: number; empty: boolean; samples: Set<string>;
      }
    >();
    for (const it of items) {
      const key = String(it.account_id);
      const title = it.account_name || it.account_email || `主号 #${it.account_id}`;
      const sample = (it.note || it.label || '').trim();
      const unread = vaultItemUnread(it, byAlias);
      const ex = map.get(key);
      if (ex) {
        ex.count += 1;
        ex.unread += unread;
        if (sample && ex.samples.size < 3) ex.samples.add(sample);
      } else {
        const samples = new Set<string>();
        if (sample) samples.add(sample);
        map.set(key, { key, title, count: 1, unread, empty: false, samples });
      }
    }
    return Array.from(map.values())
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        return a.title.localeCompare(b.title);
      })
      .map((entry) => ({
        key: entry.key,
        title: entry.title,
        count: entry.count,
        unread: entry.unread,
        empty: entry.empty,
        preview:
          entry.samples.size > 0 ? Array.from(entry.samples).join(' / ') : '按所属主号归类',
      }));
  }, [items, groupMode, byAlias]);

  const clearAccountParam = useCallback(() => {
    if (!accountParam) return;
    suppressNextResetRef.current = true;
    const next = new URLSearchParams(searchParams);
    next.delete('account');
    setSearchParams(next, { replace: true });
  }, [accountParam, searchParams, setSearchParams]);

  const handleGroupModeChange = (nextMode: GroupMode) => {
    if (nextMode === groupMode) return;
    setGroupMode(nextMode);
    setSelectedCategory(ALL_CATEGORY);
    setSelectedIds(new Set());
    setCategoriesOpen(false);
    clearAccountParam();
  };

  const handleGroupKey = (event: React.KeyboardEvent<HTMLButtonElement>, mode: GroupMode) => {
    let next: GroupMode;
    switch (event.key) {
      case 'Home': next = 'note'; break;
      case 'End': next = 'account'; break;
      case 'ArrowRight':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowUp': next = mode === 'note' ? 'account' : 'note'; break;
      default: return;
    }
    event.preventDefault();
    handleGroupModeChange(next);
    const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[next === 'note' ? 0 : 1]?.focus();
  };

  const handleSelectCategory = (next: ActiveCategory) => {
    setSelectedCategory(next);
    setSelectedIds(new Set());
    setCategoriesOpen(false);
    if (next.mode !== 'account' || next.key !== accountParam) {
      clearAccountParam();
    }
  };

  const query = queryInput.trim().toLowerCase();
  const clearQuery = () => {
    setQueryInput('');
    document.getElementById('vault-search')?.focus();
  };

  const vaultUnreadMails = useMemo(() => {
    if (vaultUnread && Number.isFinite(vaultUnread.mails)) return Math.max(0, vaultUnread.mails);
    return items.reduce((sum, it) => sum + vaultItemUnread(it, byAlias), 0);
  }, [items, vaultUnread, byAlias]);

  const globalMatchCount = useMemo(
    () =>
      items.filter(
        (it) => matchesVaultQuery(it, query) && (!unreadOnly || vaultItemUnread(it, byAlias) > 0)
      ).length,
    [items, query, unreadOnly, byAlias]
  );

  const scopedItems = useMemo(() => {
    return items.filter((it) => {
      if (selectedCategory.mode === 'note') {
        if (vaultNoteKey(it.note) !== selectedCategory.key) return false;
      } else if (selectedCategory.mode === 'account') {
        if (String(it.account_id) !== selectedCategory.key) return false;
      }
      return matchesVaultQuery(it, query);
    });
  }, [items, selectedCategory, query]);

  const visibleItems = useMemo(
    () => (unreadOnly ? scopedItems.filter((it) => vaultItemUnread(it, byAlias) > 0) : scopedItems),
    [scopedItems, unreadOnly, byAlias]
  );

  const warmupUnread = useCallback(
    (item: VaultItem) => vaultItemUnread(item, byAlias),
    [byAlias]
  );
  useUnreadPreviewWarmup(visibleItems, sessionGen, warmupUnread, warmupAliasId);

  const {
    expandedAliasId, closingPreview, openingHeight, toggleLatestPreview, closeLatestPreview, dismissPreview, finishClosing,
  } = useMailPreviewRows(visibleItems, reducedMotion);

  const setUnreadFilter = useCallback((next: boolean) => {
    setSelectedIds(new Set());
    closeLatestPreview();
    const nextParams = new URLSearchParams(searchParams);
    if (next) nextParams.set('unread', '1');
    else nextParams.delete('unread');
    if (nextParams.toString() !== searchParams.toString()) {
      setSearchParams(nextParams, { replace: true });
    }
  }, [closeLatestPreview, searchParams, setSearchParams]);

  useLayoutEffect(() => {
    closeLatestPreview();
  }, [closeLatestPreview, authenticated, sessionGen, query, groupMode, selectedCategory.mode, selectedCategory.key, accountParam, unreadOnly]);

  const tablePanel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const viewport = tablePanel.current?.querySelector<HTMLElement>('[data-slot="table-container"]');
    if (viewport) viewport.scrollTop = 0;
  }, [query, groupMode, selectedCategory.mode, selectedCategory.key, unreadOnly]);

  // Replay on a directory change, never on search keystrokes or live arrivals.
  useLayoutEffect(() => {
    if (reducedMotion) return;
    const body = tablePanel.current?.querySelector('tbody');
    const enter = body?.animate(
      [{ opacity: 0.58, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
      { duration: 190, easing: 'cubic-bezier(.2,.8,.25,1)' }
    );
    return () => enter?.cancel();
  }, [groupMode, selectedCategory.mode, selectedCategory.key, unreadOnly, reducedMotion]);

  const filterVersion = useRef(0);
  useLayoutEffect(() => {
    setSelectedIds((prev) => prev.size ? new Set() : prev);
    setBatchDeleteOpen(false);
    setNoteTarget(null);
    setUnvaultTarget(null);
    setPurgeTarget(null);
    return () => { filterVersion.current++; };
  }, [query, groupMode, selectedCategory.mode, selectedCategory.key, accountParam, unreadOnly]);

  const visibleIds = useRef(new Set<number>());
  useLayoutEffect(() => {
    const valid = new Set(visibleItems.map((x) => x.id));
    visibleIds.current = valid;
    setNoteTarget((target) => target && valid.has(target.id) ? target : null);
    setUnvaultTarget((target) => target && valid.has(target.id) ? target : null);
    setPurgeTarget((target) => target && valid.has(target.id) ? target : null);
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

  useLayoutEffect(() => {
    if (!selectedIds.size) setBatchDeleteOpen(false);
  }, [selectedIds]);

  const handleSaveNote = async (note: string) => {
    if (!noteTarget || deletingIds?.has(noteTarget.id)) return;
    await api.updateVaultNote(noteTarget.id, note);
    toast.success('备注已保存');
    setNoteTarget(null);
    loadVault(true);
  };

  const handleUnvault = async () => {
    if (
      !unvaultTarget ||
      deletingIds?.has(unvaultTarget.id) ||
      !visibleIds.current.has(unvaultTarget.id)
    ) return;
    if (expandedAliasId === unvaultTarget.id) closeLatestPreview();
    try {
      await api.removeFromVault(unvaultTarget.id);
      setItems((prev) => prev.filter((item) => item.id !== unvaultTarget.id));
      toast.success('已移出自用收藏');
      setUnvaultTarget(null);
      void refreshUnread();
      loadVault(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '移出失败');
    }
  };

  const handlePurge = async () => {
    if (!purgeTarget || deletingIds?.has(purgeTarget.id) || !visibleIds.current.has(purgeTarget.id)) return;
    if (expandedAliasId === purgeTarget.id) closeLatestPreview();
    try {
      await api.purgeVaultedAlias(purgeTarget.id);
      setItems((prev) => prev.filter((item) => item.id !== purgeTarget.id));
      toast.success('已永久删除自用邮箱');
      setPurgeTarget(null);
      void refreshUnread();
      loadVault(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleBatchDelete = async () => {
    const version = filterVersion.current;
    const ids = Array.from(selectedIds).filter((id) => visibleIds.current.has(id));
    if (!ids.length || busyBatch) return;
    if (expandedAliasId !== null && ids.includes(expandedAliasId)) closeLatestPreview();
    setDeletingIds(new Set(ids));
    setBatchDeleteOpen(false);
    setBatchProgress({ label: '正在批量永久删除', completed: 0, total: ids.length });
    try {
      let deleted = 0;
      let failed = 0;
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        if (version !== filterVersion.current || chunk.some((id) => !visibleIds.current.has(id))) {
          failed += ids.length - i;
          break;
        }
        const res = await api.batchDeleteVault(chunk);
        deleted += res.deleted_count;
        failed += res.failed.length + res.skipped.length;
        const removed = new Set(res.deleted_ids);
        setItems((prev) => prev.filter((item) => !removed.has(item.id)));
        setBatchProgress({
          label: '正在批量永久删除',
          completed: Math.min(i + chunk.length, ids.length),
          total: ids.length,
        });
      }
      if (version === filterVersion.current) setSelectedIds(new Set());
      if (failed > 0) toast.warning(`已删除 ${deleted} 个，跳过/失败 ${failed} 个`);
      else toast.success(`已永久删除 ${deleted} 个自用邮箱`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量删除失败');
    } finally {
      void refreshUnread();
      void loadVault(true);
      setDeletingIds(null);
      setBatchProgress(null);
    }
  };

  const batchPct =
    batchProgress && batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  const allSelected = visibleItems.length > 0 && selectedIds.size === visibleItems.length;
  const someSelected = selectedIds.size > 0 && selectedIds.size < visibleItems.length;

  const renderGroupTabs = () => (
    <SlidingSegments selection={groupMode} className="op-seg-tabs" role="radiogroup" aria-label="自用分类方式">
      <button
        type="button"
        role="radio"
        aria-checked={groupMode === 'note'}
        tabIndex={groupMode === 'note' ? 0 : -1}
        onKeyDown={(event) => handleGroupKey(event, 'note')}
        aria-controls={VAULT_CATEGORY_PANEL_ID}
        data-active={groupMode === 'note' ? 'true' : undefined}
        className="op-seg-tab"
        onClick={() => handleGroupModeChange('note')}
      >
        <span className="hidden sm:inline">按用途目录</span>
        <span className="sm:hidden">按用途</span>
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={groupMode === 'account'}
        tabIndex={groupMode === 'account' ? 0 : -1}
        onKeyDown={(event) => handleGroupKey(event, 'account')}
        aria-controls={VAULT_CATEGORY_PANEL_ID}
        data-active={groupMode === 'account' ? 'true' : undefined}
        className="op-seg-tab"
        onClick={() => handleGroupModeChange('account')}
      >
        <span className="hidden sm:inline">按主号目录</span>
        <span className="sm:hidden">按主号</span>
      </button>
    </SlidingSegments>
  );

  return (
    <>
      <PageTopbar
        title="自用收藏"
        badge={
          loadError && items.length === 0 ? null : (
            <StatusDot
              pill
              tone="ok"
              label={`防误删隔离 · ${items.length} 个`}
              className="max-sm:hidden"
            />
          )
        }
        actions={
          <>
            <div className="vault-topbar-groups">{renderGroupTabs()}</div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              className="op-topbar-btn"
              onClick={() => loadVault(false)}
              aria-label="刷新自用收藏"
            >
              <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.7} />
              <span className="hidden sm:inline">刷新</span>
            </Button>
          </>
        }
      />

      <BlurFade duration={0.28} offset={4} blur="3px" className="mail-page vault-page">
        <div className="vault-mobile-groups">{renderGroupTabs()}</div>
        {/* Top Responsive 4-Column Folder Grid (1 -> 2 -> 3 -> 4 via Container Query) */}
        <div
          id={VAULT_CATEGORY_PANEL_ID}
          className="vault-category-panel"
          onKeyDown={(event) => {
            if (categoriesOpen && event.key === 'Escape') {
              setCategoriesOpen(false);
              event.currentTarget.querySelector<HTMLButtonElement>('.vault-folder-toggle')?.focus();
            }
          }}
          onBlur={(event) => {
            if (categoriesOpen && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
              setCategoriesOpen(false);
            }
          }}
        >
          {loading && items.length === 0 ? (
            <div className="vault-folder-grid">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="op-card flex items-center gap-3 p-3.5">
                  <Skeleton className="size-9 shrink-0 rounded-[9px]" />
                  <div className="flex-1 space-y-1.5">
                    <Skeleton className="h-4 w-24" />
                    <Skeleton className="h-3 w-32" />
                  </div>
                  <Skeleton className="h-5 w-6" />
                </div>
              ))}
            </div>
          ) : loadError && items.length === 0 ? (
            <div className="op-card vault-load-state" role="alert">
              <p>自用收藏加载失败：{loadError}</p>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={loading}
                onClick={() => loadVault(false)}
              >
                <RefreshCw
                  className={`size-3 ${loading ? 'animate-spin' : ''}`}
                  strokeWidth={1.7}
                />
                重试
              </Button>
            </div>
          ) : items.length === 0 ? (
            <div className="op-card vault-empty-state">
              <span className="vault-empty-icon" aria-hidden="true">
                <Star className="size-6" strokeWidth={1.7} />
              </span>
              <p className="vault-empty-title">暂无自用收藏</p>
              <p className="vault-empty-desc">
                在「全部邮箱」点击星标，将常用邮箱移到这里。自用邮箱不开放外部访问。
              </p>
              <Button asChild size="sm" className="vault-empty-action">
                <Link to="/aliases">前往全部邮箱</Link>
              </Button>
            </div>
          ) : (
            <>
              <div className="vault-folder-toggle-row">
                <button
                  type="button"
                  className="vault-folder-toggle"
                  aria-expanded={categoriesOpen}
                  aria-controls={`${VAULT_CATEGORY_PANEL_ID}-grid`}
                  onClick={() => setCategoriesOpen((open) => !open)}
                >
                  <VaultFolderMark stacked />
                  <span className="min-w-0 flex-1 text-left">
                    <span className="vault-folder-toggle-meta">
                      {groupMode === 'note' ? '按用途' : '按主号'} · {categories.length + 1} 个目录
                    </span>
                  </span>
                  <span className="vault-folder-toggle-action">
                    {categoriesOpen ? '收起目录' : '切换目录'}
                    <ChevronDown className="size-3.5" strokeWidth={1.7} />
                  </span>
                </button>
              </div>
              <div
                id={`${VAULT_CATEGORY_PANEL_ID}-grid`}
                className="vault-folder-grid"
                data-mobile-open={categoriesOpen ? 'true' : 'false'}
              >
              {/* Direct "All Vault" Folder Tile */}
              <button
                type="button"
                className="vault-folder-card"
                data-active={selectedCategory.mode === 'all' ? 'true' : undefined}
                aria-pressed={selectedCategory.mode === 'all'}
                onClick={() => handleSelectCategory(ALL_CATEGORY)}
              >
                <span className="vault-folder-icon" aria-hidden="true">
                  <VaultFolderMark stacked />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-[var(--op-text-1)]">
                    全部自用
                  </div>
                  <div className="mt-0.5 truncate text-[11.5px] text-[var(--op-text-3)]">
                    查看所有自用邮箱
                  </div>
                </div>
                <span className="vault-folder-meta">
                  <span className="font-mono text-[14px] font-bold text-[var(--op-text-1)] tabular-nums">
                    {items.length}
                  </span>
                  {vaultUnreadMails > 0 ? (
                    <span className="vault-folder-unread">{vaultUnreadMails} 封未读</span>
                  ) : null}
                </span>
              </button>

              {categories.map((cat) => {
                const isActive =
                  selectedCategory.mode === groupMode && selectedCategory.key === cat.key;
                return (
                  <button
                    key={`${groupMode}-${cat.key}`}
                    type="button"
                    className="vault-folder-card"
                    data-active={isActive ? 'true' : undefined}
                    aria-pressed={isActive}
                    onClick={() =>
                      handleSelectCategory({
                        mode: groupMode,
                        key: cat.key,
                        title: cat.title,
                      })
                    }
                  >
                    <span className="vault-folder-icon" aria-hidden="true">
                      <VaultFolderMark />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold text-[var(--op-text-1)]">
                        {cat.title}
                      </div>
                      <div className="mt-0.5 truncate text-[11.5px] text-[var(--op-text-3)]">
                        {cat.preview}
                      </div>
                    </div>
                    <span className="vault-folder-meta">
                      <span className="font-mono text-[14px] font-bold text-[var(--op-text-1)] tabular-nums">
                        {cat.count}
                      </span>
                      {cat.unread > 0 ? (
                        <span className="vault-folder-unread">{cat.unread} 封未读</span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
              </div>
            </>
          )}
        </div>

        {/* Bottom Seamless .op-card Displaying Current Folder's Vault Table */}
        {items.length > 0 || loading ? (
          <section ref={tablePanel} className="op-card overflow-hidden vault-table-panel">
            {loadError && items.length > 0 ? (
              <div className="vault-load-banner" role="alert">
                <span>更新失败：{loadError}（当前显示的是上次结果）</span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={loading}
                  onClick={() => loadVault(false)}
                >
                  <RefreshCw
                    className={`size-3 ${loading ? 'animate-spin' : ''}`}
                    strokeWidth={1.7}
                  />
                  重试
                </Button>
              </div>
            ) : null}
            <div className="op-toolbar-strip space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h2 className="truncate text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                    {selectedCategory.title}
                  </h2>
                  <span className="op-count-badge" title="当前筛选下可见邮箱数">
                    {visibleItems.length} 个邮箱
                  </span>
                  {selectedCategory.mode !== 'all' ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="h-6 px-2 text-[11.5px] text-[var(--op-text-3)]"
                      onClick={() => handleSelectCategory(ALL_CATEGORY)}
                    >
                      查看全部
                    </Button>
                  ) : null}
                  <span className="vault-unread-summary" title="自用收藏未读总封数">
                    自用总未读 <strong>{vaultUnreadMails}</strong> 封
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="vault-unread-toggle"
                    data-active={unreadOnly ? 'true' : undefined}
                    aria-pressed={unreadOnly}
                    title={unreadOnly ? '关闭只看未读，返回当前目录全部邮箱' : '只看有未读的自用邮箱'}
                    onClick={() => setUnreadFilter(!unreadOnly)}
                  >
                    只看未读
                  </Button>
                </div>

                <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto sm:flex-nowrap">
                  <div className="mail-search min-w-[200px] flex-1 sm:w-64 sm:flex-initial">
                    <Search className="mail-search-icon" strokeWidth={1.7} />
                    <Input
                      id="vault-search"
                      value={queryInput}
                      onChange={(e) => setQueryInput(e.target.value)}
                      placeholder={
                        selectedCategory.mode === 'all'
                          ? '搜索自用邮箱、备注或主号…'
                          : `在「${selectedCategory.title}」中筛选…`
                      }
                      aria-label="搜索自用邮箱或用途备注"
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
                  </div>

                  <span className="hidden shrink-0 text-[11.5px] text-[var(--op-text-3)] xl:inline">
                    已隔离外部短链访问 · 仅后台管理可见
                  </span>
                </div>
              </div>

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

            {selectedIds.size > 0 ? (
              <div className="mail-batch-bar" role="region" aria-label="批量操作">
                <div className="mail-batch-bar__left">
                  <span className="mail-batch-bar__info">已选 {selectedIds.size} 个</span>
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
                <div className="mail-batch-bar__actions">
                  <Button
                    type="button"
                    variant="destructive"
                    size="xs"
                    className="tabular-nums"
                    onClick={() => setBatchDeleteOpen(true)}
                    disabled={busyBatch}
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.7} />
                    批量永久删除 ({selectedIds.size})
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="mail-mobile-select">
              <Checkbox
                checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                disabled={busyBatch || visibleItems.length === 0}
                onCheckedChange={(v) =>
                  setSelectedIds(v === true ? new Set(visibleItems.map((x) => x.id)) : new Set())
                }
                aria-label="全选"
              />
              <span>全选当前目录</span>
              <span className="mail-mobile-select-count">已选 {selectedIds.size} 个</span>
            </div>

            <Table className="mail-table vault-table">
              <TableHeader>
                <TableRow>
                  <TableHead className="mail-col-check w-11 pl-4 sm:pl-5">
                    <Checkbox
                      checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                      disabled={busyBatch || visibleItems.length === 0}
                      onCheckedChange={(v) =>
                        setSelectedIds(
                          v === true ? new Set(visibleItems.map((x) => x.id)) : new Set()
                        )
                      }
                      aria-label="全选"
                    />
                  </TableHead>
                  <TableHead className="mail-col-address">隐私邮箱</TableHead>
                  <TableHead className="mail-col-note">用途备注</TableHead>
                  <TableHead className="mail-col-account">所属主号</TableHead>
                  <TableHead className="mail-col-count">邮件数</TableHead>
                  <TableHead className="mail-col-latest">最近收信</TableHead>
                  <TableHead className="mail-col-actions pr-4 text-right sm:pr-5">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading && items.length === 0 ? (
                  Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i} className="mail-empty-row">
                      <TableCell colSpan={7} className="px-5 py-3.5">
                        <Skeleton className="h-5 w-full" />
                      </TableCell>
                    </TableRow>
                  ))
                ) : visibleItems.length === 0 ? (
                  <TableRow className="mail-empty-row">
                    <TableCell
                      colSpan={7}
                      className="py-14 text-center text-[13px] text-[var(--op-text-3)]"
                    >
                      <div className="flex flex-col items-center justify-center gap-2">
                        <span>
                          {query
                            ? unreadOnly
                              ? '当前筛选下没有匹配的未读自用邮箱'
                              : '当前目录没有匹配的自用邮箱'
                            : unreadOnly
                              ? '当前目录暂无未读自用邮箱'
                              : '当前目录暂无自用邮箱'}
                        </span>
                        {query || unreadOnly || (selectedCategory.mode !== 'all' && globalMatchCount > 0) ? (
                          <div className="flex flex-wrap items-center justify-center gap-2">
                            {unreadOnly ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                onClick={() => setUnreadFilter(false)}
                              >
                                关闭只看未读
                              </Button>
                            ) : null}
                            {query ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                onClick={clearQuery}
                              >
                                清空搜索
                              </Button>
                            ) : null}
                            {selectedCategory.mode !== 'all' && globalMatchCount > 0 ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                onClick={() => handleSelectCategory(ALL_CATEGORY)}
                              >
                                在全部自用中查看 ({globalMatchCount} 个匹配)
                              </Button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  visibleItems.map((item) => {
                    const checked = selectedIds.has(item.id);
                    const deleting = deletingIds?.has(item.id);
                    const expanded = expandedAliasId === item.id;
                    const PreviewIcon = expanded ? EyeOff : Eye;
                    const previewLabel = expanded ? '收起最新来信' : '预览最新来信';
                    const otpUrl = item.short_otp_url?.trim();
                    const otpValue = item.address?.trim() && item.short_code?.trim() &&
                      otpUrl && !/^(?:(?:https?:)?\/\/[^/?#]+)?\/json\/?(?:[?#].*)?$/i.test(otpUrl)
                      ? `${item.address}----${otpUrl}`
                      : '';
                    const acctLabel =
                      item.account_name || item.account_email || `主号 #${item.account_id}`;
                    const unread = vaultItemUnread(item, byAlias);
                    return (
                      <Fragment key={item.id}>
                        <TableRow
                          data-alias-row={item.id}
                          data-state={checked ? 'selected' : undefined}
                          data-unread={unread > 0 ? 'true' : undefined}
                          data-preview-disabled={busyBatch ? 'true' : undefined}
                          tabIndex={0}
                          aria-label={`邮箱 ${item.address}`}
                          onKeyDown={(event) => {
                            if (event.target !== event.currentTarget) return;
                            if (
                              event.defaultPrevented ||
                              event.repeat ||
                              event.nativeEvent.isComposing ||
                              event.ctrlKey ||
                              event.metaKey ||
                              event.altKey ||
                              event.shiftKey
                            ) return;
                            if (event.key !== 'Enter' && event.key !== ' ') return;
                            if (busyBatch || deleting) return;
                            event.preventDefault();
                            toggleLatestPreview(item, event.currentTarget);
                          }}
                          onClick={(event) => {
                            if (busyBatch || !shouldToggleMailPreview(event)) return;
                            event.currentTarget.focus({ preventScroll: true });
                            toggleLatestPreview(item, event.currentTarget);
                          }}
                        >
                        <TableCell className="mail-col-check pl-4 sm:pl-5">
                          <Checkbox
                            checked={checked}
                            disabled={busyBatch}
                            onCheckedChange={(v) =>
                              setSelectedIds((prev) => {
                                const next = new Set(prev);
                                if (v === true) next.add(item.id);
                                else next.delete(item.id);
                                return next;
                              })
                            }
                            aria-label={`选择 ${item.address}`}
                          />
                        </TableCell>
                        <TableCell className="mail-col-address">
                          <div className="mail-address-cell vault-address-cell flex min-w-0 flex-col">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="link"
                                    size="xs"
                                    className="vault-address-btn text-left font-semibold text-[var(--op-text-1)]"
                                    style={{ fontFamily: 'var(--ds-font-mono)' }}
                                    title={item.address}
                                    onClick={() =>
                                      copyWithFeedback(item.address, '邮箱地址已复制')
                                    }
                                  >
                                    {item.address.lastIndexOf('@') > 0 ? (
                                      <>
                                        {item.address.slice(0, item.address.lastIndexOf('@'))}
                                        <wbr />@{item.address.slice(item.address.lastIndexOf('@') + 1)}
                                      </>
                                    ) : (
                                      item.address
                                    )}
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
                            <div className="vault-address-meta">
                              <span className="vault-meta-item vault-meta-item--note">
                                <span className="vault-meta-label">用途：</span>
                                <span className="vault-meta-value" title={item.note || undefined}>
                                  {item.note || '未填写'}
                                </span>
                              </span>
                              {item.label ? (
                                <span className="vault-meta-item vault-meta-item--label">
                                  <span className="vault-meta-label">标签：</span>
                                  <span className="vault-meta-value" title={item.label}>
                                    {item.label}
                                  </span>
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="mail-col-note">
                          <button
                            type="button"
                            disabled={deleting}
                            onClick={() => setNoteTarget(item)}
                            title={item.note || undefined}
                            className="group inline-flex max-w-full items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[12px] text-[var(--op-text-2)] transition-colors hover:bg-[var(--op-hover)] hover:text-[var(--op-text-1)]"
                          >
                            <span className="truncate">
                              {item.note || (
                                <span className="text-[var(--op-text-3)]">添加用途备注</span>
                              )}
                            </span>
                            <Pencil
                              className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-70"
                              strokeWidth={1.7}
                            />
                          </button>
                        </TableCell>
                        <TableCell className="mail-col-account">
                          <span className="mail-account-name op-account-dot" style={accountDotStyle(item.account_id)} title={acctLabel}>{acctLabel}</span>
                        </TableCell>
                        <TableCell className="mail-col-count text-[12px] whitespace-nowrap tabular-nums">
                          <span className="text-[var(--op-text-2)]">{item.total ?? 0} 封</span>
                        </TableCell>
                        <TableCell className="mail-col-latest mail-col-time">
                          {formatShortTime(item.latest_received_at)}
                        </TableCell>
                        <TableCell className="mail-col-actions pr-4 sm:pr-5">
                          <div className="mail-actions">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  className="vault-row-action mail-read-action"
                                  onClick={() => openInbox(item.address, true)}
                                  aria-label={
                                    unread > 0
                                      ? `查看邮件（${unread} 封未读）`
                                      : '查看邮件'
                                  }
                                >
                                  <MailOpen className="size-3" strokeWidth={1.75} />
                                  <span>读信</span>
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent>
                                {unread > 0
                                  ? `查看邮件（${unread} 封未读）`
                                  : '查看邮件'}
                              </TooltipContent>
                            </Tooltip>

                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="icon-xs"
                                  className="vault-preview-action"
                                  id={`alias-preview-trigger-${item.id}`}
                                  disabled={deleting}
                                  onClick={(event) => toggleLatestPreview(item, event.currentTarget)}
                                  aria-expanded={expanded}
                                  aria-controls={expanded ? `latest-preview-${item.alias_id}` : undefined}
                                  aria-label={previewLabel}
                                >
                                  <MorphIcon icon={PreviewIcon} size={14} className="size-3.5" strokeWidth={1.7} />
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent>{previewLabel}</TooltipContent>
                            </Tooltip>

                            <InlineCopyButton
                              value={otpValue}
                              label="复制取码"
                              text="取码"
                              variant="outline"
                              className="vault-row-action vault-otp-action"
                            />

                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  className="size-[26px]"
                                  id={`alias-more-${item.id}`}
                                  aria-label="更多操作"
                                >
                                  <MoreHorizontal className="size-3.5" strokeWidth={1.7} />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="w-44">
                                <DropdownMenuItem onClick={() => copyWithFeedback(otpValue, '已复制取码短链')}>
                                  <Copy className="size-3.5" strokeWidth={1.7} />
                                  复制取码
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onClick={() =>
                                    copyWithFeedback(item.short_view_url, '已复制查看链接')
                                  }
                                >
                                  <Link2 className="size-3.5" strokeWidth={1.7} />
                                  复制查看链接
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem disabled={deleting} onClick={() => setNoteTarget(item)}>
                                  <Pencil className="size-3.5" strokeWidth={1.7} />
                                  编辑用途备注
                                </DropdownMenuItem>
                                <DropdownMenuItem disabled={deleting} onClick={() => setUnvaultTarget(item)}>
                                  <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                                  移出自用收藏
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  disabled={deleting}
                                  onClick={() => setPurgeTarget(item)}
                                >
                                  <Trash2 className="size-3.5" strokeWidth={1.7} />
                                  永久删除
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </TableCell>
                        </TableRow>
                        {expanded ? (
                          <LatestMailPreview
                            openingHeight={openingHeight}
                            key={item.address}
                            colSpan={7}
                            address={item.address}
                            aliasId={item.alias_id}
                            inboxOpen={Boolean(
                              inboxTarget?.isVaulted &&
                              inboxTarget.address.trim().toLowerCase() === item.address.trim().toLowerCase()
                            )}
                            inert={deleting}
                            reducedMotion={reducedMotion}
                            onOpen={(messageId) => openInbox(item.address, true, messageId)}
                            onClose={dismissPreview}
                          />
                        ) : closingPreview?.id === item.id ? (
                          <ClosingPreviewRow
                            rowId={item.id}
                            colSpan={7}
                            height={closingPreview.height}
                            reducedMotion={reducedMotion}
                            onFinish={finishClosing}
                          />
                        ) : null}
                      </Fragment>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </section>
        ) : null}

        <NoteModal
          open={Boolean(noteTarget)}
          onOpenChange={(o) => !o && setNoteTarget(null)}
          title="修改用途备注"
          address={noteTarget?.address || ''}
          initialNote={noteTarget?.note || ''}
          confirmLabel="保存备注"
          onSubmit={handleSaveNote}
        />

        <ConfirmDialog
          open={Boolean(unvaultTarget)}
          onOpenChange={(o) => !o && setUnvaultTarget(null)}
          title="移出自用收藏"
          description={`确定将 ${unvaultTarget?.address || ''} 移出吗？\n移出后将重新出现在外部列表并解除防误删保护。`}
          confirmLabel="移出"
          onConfirm={handleUnvault}
        />

        <ConfirmDialog
          open={Boolean(purgeTarget)}
          onOpenChange={(o) => !o && setPurgeTarget(null)}
          title="永久删除自用邮箱"
          description={`确定永久删除 ${purgeTarget?.address || ''} 吗？\n将同时清除凭证与全部邮件记录，不可恢复。`}
          confirmLabel="永久删除"
          destructive
          onConfirm={handlePurge}
        />

        <ConfirmDialog
          open={batchDeleteOpen}
          onOpenChange={setBatchDeleteOpen}
          title={`批量永久删除 ${selectedIds.size} 个自用邮箱`}
          description="将同时清除所选邮箱的凭证与全部邮件记录，不可恢复。"
          confirmLabel="永久删除"
          destructive
          loading={busyBatch}
          onConfirm={handleBatchDelete}
        />
      </BlurFade>
    </>
  );
}
