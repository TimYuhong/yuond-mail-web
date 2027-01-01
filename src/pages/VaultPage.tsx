import { MailActiveBackground } from '@/components/MailActiveBackground';
import { useListTransition } from '@/hooks/useListTransition';
import { EmailAddressCell, MailboxNoteCell, MailboxCheckCell, MailboxReadButton, MailboxPreviewButton, MailboxInfo, MailboxOtpButton } from '@/components/MailboxActions';
import { MailArtwork } from '../components/MailArtwork';
import { ConsoleFilter } from '@/components/ConsoleFilter';
import { Fragment, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ChevronDown,
  Copy,
  Link2,
  Pencil,
  RefreshCw,
  Star,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useMailboxPreview } from '@/components/LatestMailPreview';
import { adjacentMailbox, shouldToggleMailPreview, useMailboxReveal, type useMailPreviewRows } from '@/components/useMailPreviewRows';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { Button } from '@/components/ui/button';
import { ConsoleRefresh } from '@/components/ConsoleRefresh';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { ConsoleSearch } from '@/components/ConsoleSearch';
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
import { MailRowMenu } from '@/components/MailRowOverlays';
import './mail-layout.css';
import './vault-unread.css';
import { accountDotStyle } from './accountDotStyle';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { MailboxListToolbar } from '@/components/MailboxListToolbar';
import { useUnreadPreviewWarmup } from '../components/useUnreadPreviewWarmup';
import { NoteModal } from '../components/NoteModal';
import { VaultFolderMark } from '../components/VaultFolderMark';
import { useAuthCore, useMailRefresh, useVaultUnread } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { reconcileAliasItems } from '@/lib/aliasReconcile';
import { formatUnreadCount, formatShortTime } from '../lib/format';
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

// A short first window keeps the hidden half of a compact table out of
// layout during preview switches. Append larger batches on scroll.
const VAULT_INITIAL = 12;
const VAULT_BATCH = 24;
const UNLOADED: VaultItem[] = [];

// Keep rows whose data did not change mounted through push and selection updates.
const VaultMailboxRow = memo(function VaultMailboxRow({
  reveal,
  item, checked, deleting, expanded, unread, busyBatch, setSelectedIds, openInbox,
  copyWithFeedback, toggleLatestPreview, setNoteTarget, setUnvaultTarget, setPurgeTarget,
}: {
  reveal?: ReturnType<typeof useMailboxReveal>;
  item: VaultItem;
  checked: boolean;
  deleting: boolean;
  expanded: boolean;
  unread: number;
  busyBatch: boolean;
  setSelectedIds: React.Dispatch<React.SetStateAction<Set<number>>>;
  openInbox: ReturnType<typeof useAuthCore>['openInbox'];
  copyWithFeedback: ReturnType<typeof useAuthCore>['copyWithFeedback'];
  toggleLatestPreview: ReturnType<typeof useMailPreviewRows>['toggleLatestPreview'];
  setNoteTarget: (item: VaultItem) => void;
  setUnvaultTarget: (item: VaultItem) => void;
  setPurgeTarget: (item: VaultItem) => void;
}) {
  const otpUrl = item.short_otp_url?.trim();
  const otpValue = item.address?.trim() && item.short_code?.trim() &&
    otpUrl && !/^(?:(?:https?:)?\/\/[^/?#]+)?\/json\/?(?:[?#].*)?$/i.test(otpUrl)
    ? `${item.address}----${otpUrl}`
    : '';
  const acctLabel =
    item.account_name || item.account_email || `主号 #${item.account_id}`;
  // Opening and closing only change the highlight and the eye. Retain the
  // address, tooltips, menu and clipboard controls through these commits.
  const address = useMemo(() => (
    <TableCell className="mail-col-address">
      <EmailAddressCell className="vault-address-cell" address={item.address} unread={unread}
        onCopy={address => copyWithFeedback(address, '邮箱地址已复制')}>
        <div className="vault-address-meta">
          <span className="vault-meta-item vault-meta-item--note">
            <span className="sr-only">用途</span>
            <span className="vault-meta-value" title={item.note || undefined}>
              {item.note || '未填写'}
            </span>
          </span>
          {item.label && item.label.trim() !== item.note?.trim() ? (
            <span className="vault-meta-item vault-meta-item--label">
              <span className="sr-only">标签</span>
              <span className="vault-meta-value" title={item.label}>
                {item.label}
              </span>
            </span>
          ) : null}
        </div>
      </EmailAddressCell>
    </TableCell>
  ), [item.address, item.label, item.note, unread, copyWithFeedback]);
  const details = useMemo(() => (
    <>
      <MailboxNoteCell label="用途" value={item.note} disabled={deleting} onEdit={() => setNoteTarget(item)} />
      <TableCell className="mail-col-account">
        <span className="mail-account-name op-account-dot" style={accountDotStyle(item.account_id)} title={acctLabel}>{acctLabel}</span>
      </TableCell>
      <TableCell className="mail-col-count text-[12px] whitespace-nowrap tabular-nums">
        <span className="text-[var(--op-text-2)]">{item.total ?? 0} 封</span>
      </TableCell>
      <TableCell className="mail-col-latest mail-col-time">
        {formatShortTime(item.latest_received_at)}
      </TableCell>
    </>
  ), [item, deleting, setNoteTarget, acctLabel]);
  const readButton = useMemo(() => (
    <MailboxReadButton unread={unread} onClick={() => openInbox(item.address, true)} />
  ), [item.address, unread, openInbox]);
  const actions = useMemo(() => (
    <>
      <MailboxOtpButton value={otpValue} />
      <MailRowMenu id={item.id} label={`更多操作 · ${item.address}`}>
        {() => (
          <>
            <MailboxInfo item={item} account={acctLabel} />
            <DropdownMenuItem onClick={() => copyWithFeedback(otpValue, '已复制取码短链')}>
              <Copy className="size-3.5" strokeWidth={1.7} />
              复制取码
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() =>
                copyWithFeedback(item.short_view_url, '已复制查看链接，自用期间外部访问受限')
              }
            >
              <Link2 className="size-3.5" strokeWidth={1.7} />
              复制查看链接（自用期间受限）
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
          </>
        )}
      </MailRowMenu>
    </>
  ), [item, otpValue, acctLabel, copyWithFeedback, deleting, setNoteTarget, setUnvaultTarget, setPurgeTarget]);
  return (
    <TableRow
      inert={deleting}
      data-alias-row={item.id}
      data-expanded={expanded || undefined}
      data-state={checked ? 'selected' : undefined}
      data-unread={unread > 0 ? 'true' : undefined}
      data-preview-disabled={busyBatch ? 'true' : undefined}
      tabIndex={0}
      aria-label={`邮箱 ${item.address}`}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.shiftKey
        ) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          adjacentMailbox(event.currentTarget, event.key)?.focus();
          return;
        }
        if (event.repeat || busyBatch || deleting) return;
        if (event.key.toLowerCase() === 'c') {
          event.preventDefault();
          void copyWithFeedback(item.address, '邮箱地址已复制');
          return;
        }
        if (event.key !== 'Enter' && event.key !== ' ' && event.key.toLowerCase() !== 'o') return;
        event.preventDefault();
        toggleLatestPreview(item, event.currentTarget);
      }}
      onClick={(event) => {
        if (busyBatch || !shouldToggleMailPreview(event)) return;
        event.currentTarget.focus({ preventScroll: true });
        toggleLatestPreview(item, event.currentTarget);
      }}
    >
      <MailboxCheckCell address={item.address} checked={checked} expanded={expanded} disabled={busyBatch}
        onChange={checked => setSelectedIds(prev => {
          const next = new Set(prev);
          if (checked) next.add(item.id);
          else next.delete(item.id);
          return next;
        })} />
      {address}
      {details}
      <TableCell className="mail-col-actions pr-4 sm:pr-5">
        <div className="mail-actions" ref={reveal} data-alias-reveal={reveal ? 'vault' : undefined}>
          {readButton}
          <MailboxPreviewButton rowId={item.id} aliasId={item.alias_id}
            disabled={deleting || busyBatch} expanded={expanded} onToggle={(button) => toggleLatestPreview(item, button)} />

          {actions}
        </div>
      </TableCell>
    </TableRow>
  );
});

// Keep open/close state below the directory and dialogs. The folder spring
// and the controls must not participate in a mailbox layout transition.
type ClosePreview = (ids?: readonly number[]) => void;
type VaultActions = Pick<React.ComponentProps<typeof VaultMailboxRow>,
  'setSelectedIds' | 'openInbox' | 'copyWithFeedback' | 'setNoteTarget' | 'setUnvaultTarget' | 'setPurgeTarget'>;

// Even a short directory can overflow a small viewport. Give it the same
// definite scrollport as a full batch *before* a preview starts. Keep a
// fitting table intrinsic so the card still grows and shrinks with its rows.
function observeVaultFrame(frame: HTMLDivElement | null) {
  const table = frame?.querySelector('table');
  const port = table?.parentElement;
  if (!frame || !table || !port) return;
  let update: number | undefined;
  const observer = new ResizeObserver(() => {
    if (update !== undefined) cancelAnimationFrame(update);
    update = undefined;
    // Ignore transient growth from a fold. Re-evaluate on viewport changes
    // or once the table returns to its natural size.
    const bounded = frame.hasAttribute('data-overflow');
    if (!bounded && table.querySelector('.latest-preview-motion')) return;
    const overflow = table.offsetHeight - port.clientHeight;
    if (bounded ? overflow >= -1 : overflow <= 1) return;
    update = requestAnimationFrame(() => {
      update = undefined;
      if (bounded || !table.querySelector('.latest-preview-motion')) frame.toggleAttribute('data-overflow', !bounded);
    });
  });
  observer.observe(table);
  observer.observe(port);
  return () => {
    observer.disconnect();
    if (update !== undefined) cancelAnimationFrame(update);
    frame.removeAttribute('data-overflow');
  };
}

const VaultMailboxTable = memo(function VaultMailboxTable({
  renderedItems, fullBatch, initialLoading, selectAll, children, selectedIds, deletingIds,
  byAlias, reveal, closeRef, ...actions
}: VaultActions & {
  renderedItems: VaultItem[];
  fullBatch: boolean;
  initialLoading: boolean;
  selectAll: React.ReactNode;
  children: React.ReactNode;
  selectedIds: ReadonlySet<number>;
  deletingIds: ReadonlySet<number> | null;
  byAlias?: Record<number, number>;
  reveal?: ReturnType<typeof useMailboxReveal>;
  closeRef: React.Ref<ClosePreview>;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const busyBatch = deletingIds !== null;
  const {
    colSpan, headerRef, expandedAliasId, toggleLatestPreview, closeLatestPreview, renderPreview,
  } = useMailboxPreview(renderedItems, reducedMotion, true);
  useImperativeHandle(closeRef, () => (ids?: readonly number[]) => {
    if (!ids || (expandedAliasId !== null && ids.includes(expandedAliasId))) closeLatestPreview();
  }, [expandedAliasId, closeLatestPreview]);

  return (
    <div className="vault-table-frame" ref={fullBatch ? undefined : observeVaultFrame}>
      <Table id="vault-mailboxes" role="table" className="mail-table vault-table">
        <TableHeader ref={headerRef}>
          <TableRow>
            <TableHead className="mail-col-check w-11 pl-4 sm:pl-5">
              {selectAll}
            </TableHead>
            <TableHead className="mail-col-address">邮箱地址</TableHead>
            <TableHead className="mail-col-note">用途</TableHead>
            <TableHead className="mail-col-account">所属主号</TableHead>
            <TableHead className="mail-col-count">邮件数</TableHead>
            <TableHead className="mail-col-latest">最新来信</TableHead>
            <TableHead className="mail-col-actions pr-4 text-right sm:pr-5">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {initialLoading ? (
            Array.from({ length: 5 }).map((_, i) => (
              <TableRow key={i} className="mail-empty-row">
                <TableCell colSpan={colSpan} className="px-5 py-3.5">
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ))
          ) : !renderedItems.length ? (
            <TableRow className="mail-empty-row">
              <TableCell
                colSpan={colSpan}
                className="py-14 text-center text-[13px] text-[var(--op-text-3)]"
              >
                {children}
              </TableCell>
            </TableRow>
          ) : (
            renderedItems.map((item, index) => (
              <Fragment key={item.id}>
                <VaultMailboxRow
                  {...actions} item={item} checked={selectedIds.has(item.id)}
                  reveal={index === renderedItems.length - 1 ? reveal : undefined}
                  deleting={!!deletingIds?.has(item.id)} busyBatch={busyBatch}
                  expanded={expandedAliasId === item.id} unread={vaultItemUnread(item, byAlias)}
                  toggleLatestPreview={toggleLatestPreview}
                />
                {renderPreview(item, deletingIds?.has(item.id))}
              </Fragment>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
});

export function VaultPage() {
  const {
    openInbox, copyWithFeedback, refreshUnread, publishVaultUnread, inboxTarget, authenticated, sessionGen,
  } = useAuthCore();
  const vaultUnread = useVaultUnread();
  const byAlias = vaultUnread?.byAlias;
  const closePreview = useRef<ClosePreview>(null);
  const vaultSeq = useRef(0);
  const vaultRequest = useRef<AbortController | null>(null);
  const wasViewingVault = useRef(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const accountParam = searchParams.get('account');
  const unreadOnly = searchParams.get('unread') === '1';
  const prevAccountParamRef = useRef<string | null>(accountParam);
  const suppressNextResetRef = useRef(false);
  const [items, setItems] = useState<VaultItem[]>(() => api.peekVault()?.items ?? UNLOADED);
  const [loading, setLoading] = useState(items === UNLOADED);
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

  const loadVault = useCallback(async (silent = false, reuse = false) => {
    const seq = ++vaultSeq.current;
    vaultRequest.current?.abort();
    const request = new AbortController();
    vaultRequest.current = request;
    if (!silent) setLoading(true);
    try {
      const res = await api.listVault({ signal: request.signal, reuse });
      if (seq !== vaultSeq.current) return;
      const list = Array.isArray(res.items) ? res.items : null;
      const total = typeof res.total_vault_count === 'number' && Number.isFinite(res.total_vault_count)
        ? res.total_vault_count
        : undefined;
      // api.listVault() here is always the unfiltered full list; never publish a malformed/empty partial response.
      if (!list || (list.length === 0 && (total ?? 0) > 0)) {
        throw new Error('自用收藏列表数据不完整');
      }
      setItems(previous => reconcileAliasItems(previous, list));
      publishVaultUnread(list, total);
      setLoadError('');
    } catch (err) {
      if (seq !== vaultSeq.current) return;
      const msg = err instanceof Error ? err.message : '加载自用收藏失败';
      setLoadError(msg);
    } finally {
      if (vaultRequest.current === request) vaultRequest.current = null;
      if (seq === vaultSeq.current) setLoading(false);
    }
  }, [publishVaultUnread]);

  useEffect(() => {
    // A live, complete cached list (including an empty list) can paint
    // directly. Re-check it without flashing the refresh indicator.
    loadVault(true, true);
    return () => { vaultSeq.current++; vaultRequest.current?.abort(); };
  }, [loadVault]);

  // Join the tracker snapshot for the same live invalidation, including
  // responses that finished during the short view debounce.
  const refreshLive = useCallback(() => loadVault(true, true), [loadVault]);
  useMailRefresh(refreshLive, true);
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
        const sample = [it.label, it.account_name, it.account_email].map(v => v?.trim()).find(v => v && v !== raw);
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

  const scopedItems = useMemo(() => {
    if (selectedCategory.mode === 'all' && !query) return items;
    return items.filter((it) => {
      if (selectedCategory.mode === 'note') {
        if (vaultNoteKey(it.note) !== selectedCategory.key) return false;
      } else if (selectedCategory.mode === 'account') {
        if (String(it.account_id) !== selectedCategory.key) return false;
      }
      return matchesVaultQuery(it, query);
    });
  }, [items, selectedCategory, query]);

  const unreadItems = useMemo(() => scopedItems.filter(it => vaultItemUnread(it, byAlias) > 0), [scopedItems, byAlias]);
  const visibleItems = unreadOnly ? unreadItems : scopedItems;
  // The cross-folder count is only visible when a category has no matches.
  const globalMatchCount = useMemo(() => {
    if (visibleItems.length || selectedCategory.mode === 'all') return 0;
    return items.reduce((count, item) =>
      count + Number((!unreadOnly || vaultItemUnread(item, byAlias) > 0) && matchesVaultQuery(item, query)), 0);
  }, [items, query, unreadOnly, byAlias, selectedCategory.mode, visibleItems.length]);

  const tablePanel = useRef<HTMLElement>(null);
  const warmupUnread = useCallback(
    (item: VaultItem) => vaultItemUnread(item, byAlias),
    [byAlias]
  );
  // Bound initial mounts and tooltip subscriptions. Selection and batch actions
  // always use the entire filtered directory, not the progressively mounted slice.
  const directoryKey = JSON.stringify([groupMode, selectedCategory.mode, selectedCategory.key, unreadOnly]);
  const scope = JSON.stringify([sessionGen, directoryKey, query]);
  const [windowed, setWindowed] = useState({ scope, limit: VAULT_INITIAL });
  const limit = windowed.scope === scope ? windowed.limit : VAULT_INITIAL;
  // Discard old batches on a scope change before mapping the new rows.
  // The common case (no extra rows revealed) needs no second render.
  if (windowed.scope !== scope && windowed.limit !== VAULT_INITIAL) {
    setWindowed({ scope, limit: VAULT_INITIAL });
  }
  const reveal = useMailboxReveal(() => {
    // On a tall panel the boundary is already visible without any scrolling.
    // Fill the actual remaining space plus a few rows, not a full scroll batch.
    // IntersectionObserver delivers after layout, outside the preview click.
    const port = tablePanel.current?.querySelector<HTMLElement>('[data-slot="table-container"]');
    let count = VAULT_BATCH;
    if (port && port.scrollTop <= 0) {
      const sample = port.querySelector<HTMLElement>('tr[data-alias-row]')?.offsetHeight;
      if (sample) {
        const capacity = Math.ceil(port.clientHeight / sample);
        count = Math.min(VAULT_BATCH, Math.max(4, capacity + 3 - limit));
      }
    }
    setWindowed({ scope, limit: limit + count });
  });
  const renderedItems = useMemo(() =>
    typeof IntersectionObserver === 'undefined' || visibleItems.length <= limit
      ? visibleItems : visibleItems.slice(0, limit),
  [visibleItems, limit]);
  const hasMore = renderedItems.length < visibleItems.length;
  const fullBatch = hasMore || renderedItems.length >= VAULT_BATCH;
  useUnreadPreviewWarmup(renderedItems, sessionGen, warmupUnread, warmupAliasId, tablePanel);

  const setUnreadFilter = useCallback((next: boolean) => {
    setSelectedIds(new Set());
    closePreview.current?.();
    const nextParams = new URLSearchParams(searchParams);
    if (next) nextParams.set('unread', '1');
    else nextParams.delete('unread');
    if (nextParams.toString() !== searchParams.toString()) {
      setSearchParams(nextParams, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  useLayoutEffect(() => {
    closePreview.current?.();
  }, [authenticated, sessionGen, query, groupMode, selectedCategory.mode, selectedCategory.key, accountParam, unreadOnly]);

  useListTransition(tablePanel, directoryKey, 'tbody', query);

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
    closePreview.current?.([unvaultTarget.id]);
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
    closePreview.current?.([purgeTarget.id]);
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
    closePreview.current?.(ids);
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
  const selectAll = useMemo(() => (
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
  ), [allSelected, someSelected, busyBatch, visibleItems]);

  const renderGroupTabs = () => (
    <ConsoleFilter<GroupMode>
      value={groupMode}
      label="自用分类方式"
      controls={VAULT_CATEGORY_PANEL_ID}
      options={[
        { value: 'note', label: '按用途' },
        { value: 'account', label: '按主号' },
      ]}
      onChange={handleGroupModeChange}
    />
  );

  return (
    <>
      <PageTopbar
        title="自用收藏"
        badge={
          loadError && items.length === 0 ? null : (
            <span className="op-count-badge" title="自用邮箱总数">{items.length}</span>
          )
        }
        actions={
          <>
            <div className="vault-topbar-groups">{renderGroupTabs()}</div>

            <ConsoleRefresh
              label="刷新自用收藏"
              busy={loading}
              onClick={() => loadVault(false)}
              disabled={false} size="sm"
            />
          </>
        }
      />

      <div className="mail-page vault-page" data-route-ready={!loading && !loadError ? 'vault' : undefined}>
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
                在「外部邮箱」选择「移入自用收藏」。自用邮箱不开放外部访问。
              </p>
              <Button asChild size="sm" className="vault-empty-action">
                <Link to="/aliases">前往外部邮箱</Link>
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
                  <MailArtwork kind="star" />
                  <span className="min-w-0 flex-1 text-left">
                    <span className="vault-folder-toggle-meta">
                      {groupMode === 'note' ? '按用途' : '按主号'} · {categories.length} 个目录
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
                className="console-lift vault-folder-card vault-all"
                data-active={selectedCategory.mode === 'all' ? 'true' : undefined}
                aria-pressed={selectedCategory.mode === 'all'}
                onClick={() => handleSelectCategory(ALL_CATEGORY)}
              >
                {selectedCategory.mode === 'all' && <MailActiveBackground scope="folder" />}
                <span className="vault-folder-icon" aria-hidden="true">
                  <MailArtwork kind="star" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-[var(--op-text-1)]">
                    全部自用
                  </div>
                  <div className="mt-0.5 truncate text-[11.5px] text-[var(--op-text-3)]">
                    {categories.length} 个{groupMode === 'note' ? '用途' : '主号'}目录
                  </div>
                </div>
                <span className="vault-folder-meta">
                  <span className="font-mono text-[14px] font-bold text-[var(--op-text-1)] tabular-nums">
                    {items.length}
                  </span>
                  {vaultUnreadMails > 0 ? (
                    <span className="vault-folder-unread" title={`${vaultUnreadMails} 封未读`}>{formatUnreadCount(vaultUnreadMails)} 封未读</span>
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
                    className="console-lift vault-folder-card"
                    title={cat.title}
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
                    {isActive && <MailActiveBackground scope="folder" />}
                    <span className="vault-folder-icon" aria-hidden="true">
                      {cat.unread > 0 ? <MailArtwork kind="unread" /> : <VaultFolderMark />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="vault-folder-title truncate text-[13px] font-semibold text-[var(--op-text-1)]">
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
                        <span className="vault-folder-unread" title={`${cat.unread} 封未读`}>{formatUnreadCount(cat.unread)} 封未读</span>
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
          <section ref={tablePanel} className="op-card overflow-hidden vault-table-panel"
            data-full-batch={fullBatch || undefined}>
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
            <div className="op-toolbar-strip">
              <MailboxListToolbar
                title={selectedCategory.title}
                count={scopedItems.length}
                controls="vault-mailboxes"
                unread={unreadItems.length}
                unreadOnly={unreadOnly}
                onUnreadChange={setUnreadFilter}
                onShowAll={selectedCategory.mode === 'all' ? undefined : () => handleSelectCategory(ALL_CATEGORY)}
              >
                <ConsoleSearch id="vault-search" label="搜索自用邮箱、备注或主号"
                  placeholder={selectedCategory.mode === 'all' ? '搜索邮箱、备注或主号…' : '筛选当前目录邮箱或备注…'}
                  value={queryInput} onChange={setQueryInput} onClear={clearQuery} />
              </MailboxListToolbar>
              <span className="sr-only" role="status">当前可见 {visibleItems.length} 个邮箱</span>

              {batchProgress ? (
                <div className="mt-2 space-y-1.5">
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
              {selectAll}
              <span>全选当前目录</span>
              <span className="mail-mobile-select-count">已选 {selectedIds.size} 个</span>
            </div>

            <VaultMailboxTable
              renderedItems={renderedItems} fullBatch={fullBatch}
              initialLoading={loading && items.length === 0} selectAll={selectAll}
              selectedIds={selectedIds} deletingIds={deletingIds} byAlias={byAlias}
              setSelectedIds={setSelectedIds} openInbox={openInbox} copyWithFeedback={copyWithFeedback}
              setNoteTarget={setNoteTarget} setUnvaultTarget={setUnvaultTarget} setPurgeTarget={setPurgeTarget}
              reveal={hasMore ? reveal : undefined} closeRef={closePreview}
            >
              {!renderedItems.length && (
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
              )}
            </VaultMailboxTable>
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
      </div>
    </>
  );
}
