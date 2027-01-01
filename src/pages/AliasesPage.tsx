import { ListHoverPill } from '@/components/ListHoverPill';
import { reconcileAliasItems } from '@/lib/aliasReconcile';
import { modalLoaders } from '../lib/modalLoaders';
import { useListTransition } from '@/hooks/useListTransition';
import { EmailAddressCell, MailboxCheckCell, MailboxReadButton, MailboxPreviewButton, MailboxInfo, MailboxOtpButton, MailboxVaultButton } from '@/components/MailboxActions';
import { AccountMark } from '../components/AccountMark';
import { startTask } from '../lib/tasks';
import { MailArtwork } from '../components/MailArtwork';
import { ConsoleStats } from '@/components/ConsoleStats';
import { Fragment, memo, startTransition, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Copy,
  Download,
  KeyRound,
  Keyboard,
  Link2,
  Loader2,
  MailPlus,
  MoreHorizontal,
  Plus,
  SearchX,
  Star,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Eye, EyeOff } from 'lucide';
import MorphIcon from '@/components/MorphIcon';
import { ImapCopyButton } from '@/components/ImapCopyButton';
import { InlineCopyButton } from '@/components/InlineCopyButton';
import { adjacentMailbox, shouldToggleMailPreview, type useMailPreviewRows } from '@/components/useMailPreviewRows';
import { useMailboxPreview } from '@/components/LatestMailPreview';
import { Button } from '@/components/ui/button';
import { ConsoleRefresh } from '@/components/ConsoleRefresh';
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
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { MailRowMenu } from '@/components/MailRowOverlays';
import { SearchableSelect } from '@/design-system/patterns';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { accountDotStyle } from './accountDotStyle';
import './mail-layout.css';
import './list-panel.css';
import './aliases-r51.css';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { SyncStatusBadge } from '../components/MailBadges';
import { RotateCredentialDialog, type RotationTarget } from '../components/RotateCredentialDialog';
import { useAliasMailRefresh } from '../components/useAliasMailRefresh';
import { useUnreadPreviewWarmup } from '../components/useUnreadPreviewWarmup';
import { NoteModal } from '../components/NoteModal';
import { useAuthCore, useUnreadMap } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { useLazyModals } from '../hooks/useLazyModals';
import { api } from '../lib/api';
import {
  downloadTextFile,
  formatAccountDisplay,
  formatImapExportLine,
  formatLegacyDirectLink,
  formatShortTime,
  hasImapCredentials,
  hasLegacyDirectLink,
  resolveAbsoluteUrl,
} from '../lib/format';
import type { Account, AliasFilter as QuickFilter, AliasItem } from '../lib/types';
import { ALIAS_PAGE_SIZE as PAGE_SIZE, parseAliasSearchParams } from '../lib/aliasRoute';

const ALIASES_TABLE_ID = 'aliases-table-panel';

const LIST_SHORTCUTS = [
  { keys: '↑ ↓', label: '上下导航' },
  { keys: 'Enter', label: '打开读信' },
  { keys: 'C', label: '复制地址' },
  { keys: 'O', label: '预览最新来信' },
  { keys: 'J / K', label: '读信时下一封 / 上一封' },
] as const;

interface AliasRequest {
  filter: QuickFilter;
  accountId: number | null;
  query: string;
  page: number;
  debounce?: boolean;
}

type AliasResult =
  | { request: AliasRequest; sessionGen: number; data: Awaited<ReturnType<typeof api.listAliases>> }
  | { request: AliasRequest; sessionGen: number; error: string };

function aliasQuery(request: AliasRequest) {
  return { filter: request.filter, accountId: request.accountId, query: request.query,
    limit: PAGE_SIZE, offset: request.page * PAGE_SIZE };
}

const EMPTY_ITEMS: AliasItem[] = [];
const warmupAliasId = (item: AliasItem) => item.id;

// Keep every address in the page searchable and every row keyboard navigable.
// Mount secondary controls shortly before their row enters the scrollport.
function AliasRows({ panel, items, children }: {
  panel: React.RefObject<HTMLDivElement | null>;
  items: AliasItem[];
  children: (ready: (index: number) => boolean, cards: boolean) => React.ReactNode;
}) {
  const [cardsQuery] = useState(() => window.matchMedia('(max-width: 767px)'));
  const [cards, setCards] = useState(cardsQuery.matches);
  const [initial] = useState(() => {
    if (typeof IntersectionObserver === 'undefined') return PAGE_SIZE;
    const rowHeight = cardsQuery.matches ? 100 : 50;
    return Math.max(4, Math.ceil((window.innerHeight - 100) / rowHeight));
  });
  const [revealed, setRevealed] = useState<Set<number>>(() => new Set());
  useEffect(() => {
    const update = () => setCards(cardsQuery.matches);
    cardsQuery.addEventListener('change', update);
    return () => cardsQuery.removeEventListener('change', update);
  }, [cardsQuery]);
  useEffect(() => {
    if (initial >= items.length || !panel.current) return;
    // The table itself grows with its rows. Desktop scrolls the workspace,
    // narrow layouts scroll the document. Match AppShell's lg breakpoint
    // without forcing synchronous style resolution for the entire new list.
    const main = panel.current.closest('main');
    const desktop = window.matchMedia('(min-width: 64rem)');
    const rows = Array.from(panel.current.querySelectorAll('tr[data-alias-row]'));
    let observer: IntersectionObserver;
    const reveal: IntersectionObserverCallback = (entries, source) => {
      if (source !== observer) return;
      const entering = entries.filter(entry => entry.isIntersecting);
      if (!entering.length) return;
      for (const entry of entering) observer.unobserve(entry.target);
      const indices = entering.map(entry => rows.indexOf(entry.target));
      setRevealed(previous => indices.every(i => previous.has(i)) ? previous : new Set([...previous, ...indices]));
    };
    const observe = () => {
      observer?.disconnect();
      observer = new IntersectionObserver(reveal, {
        root: desktop.matches ? main : null, rootMargin: '160px 0px',
      });
      rows.slice(initial).forEach(row => observer.observe(row));
    };
    observe();
    desktop.addEventListener('change', observe);
    return () => {
      desktop.removeEventListener('change', observe);
      observer.disconnect();
    };
  }, [items, initial, panel]);
  return children(index => index < initial || revealed.has(index), cards);
}

interface BatchProgress {
  label: string;
  completed: number;
  total: number;
}

type AliasAction = (item: AliasItem) => void;

interface AliasRowActions {
  copyAddress: (address: string) => void;
  handleListKeyDown: (event: React.KeyboardEvent<HTMLTableRowElement>, item: AliasItem) => void;
  toggleLatestPreview: ReturnType<typeof useMailPreviewRows>['toggleLatestPreview'];
  toggleOne: (id: number, checked: boolean) => void;
  openInbox: ReturnType<typeof useAuthCore>['openInbox'];
  copyWithFeedback: ReturnType<typeof useAuthCore>['copyWithFeedback'];
  resolveOtpCopy: (item: AliasItem) => Promise<string | null>;
  handleCopyOtp: AliasAction;
  handleCopyView: AliasAction;
  handleCopyImap: AliasAction;
  handleToggleEnabled: AliasAction;
  handleRotate: (item: AliasItem, mode: RotationTarget['mode']) => void;
  setVaultTarget: AliasAction;
  setLabelTarget: AliasAction;
  setDeleteTarget: AliasAction;
  navigate: ReturnType<typeof useNavigate>;
}

const AliasMailboxRow = memo(function AliasMailboxRow({
  item, checked, deleting, expanded, unread, acctLabel, busyBatch, actions, ready, cards, showDates,
}: {
  item: AliasItem;
  checked: boolean;
  deleting: boolean;
  expanded: boolean;
  unread: number;
  acctLabel: string;
  busyBatch: boolean;
  actions: React.RefObject<AliasRowActions>;
  ready: boolean;
  cards: boolean;
  showDates: boolean;
}) {
  const [engaged, setEngaged] = useState(false);
  const pending = !ready && !engaged && !expanded;
  const activate = pending ? () => setEngaged(true) : undefined;
  // Plain desktop rows have a fixed height. Keep their searchable content
  // and stable keyboard target, but defer expensive controls until nearby.
  // Wrapped cards, unread badges and longer status labels need real geometry.
  const simple = pending && !cards && !checked && !unread && item.enabled && item.last_sync_status === 'ok';
  const details = useMemo(() => {
    const latestTime = formatShortTime(item.latest_received_at);
    return (
      <>
        {simple ? (
          <>
            <TableCell className="mail-col-address truncate">{item.address} {item.label}</TableCell>
            <TableCell className="mail-col-account truncate">{acctLabel}</TableCell>
          </>
        ) : (
          <>
            <TableCell className="mail-col-address">
              <EmailAddressCell address={item.address} label={item.label} unread={unread} onCopy={address => actions.current.copyAddress(address)} />
            </TableCell>
            <TableCell className="mail-col-account">
              <span className="mail-account-name op-account-dot" style={accountDotStyle(item.account_id)} title={acctLabel}>{acctLabel}</span>
              {!cards && <span className="alias-inline-time text-[11.5px] tabular-nums text-[var(--op-text-3)]">{latestTime}</span>}
            </TableCell>
          </>
        )}
        {showDates && (
          <>
            <TableCell className="mail-col-created mail-col-time">{formatShortTime(item.created_at)}</TableCell>
            <TableCell className="mail-col-accessed mail-col-time">{formatShortTime(item.last_accessed_at)}</TableCell>
          </>
        )}
        <TableCell className="mail-col-latest mail-col-time">{latestTime}</TableCell>
        <TableCell className="mail-col-status">
          <SyncStatusBadge
            plain={simple}
            enabled={item.enabled}
            status={item.last_sync_status}
            error={item.last_sync_error}
          />
        </TableCell>
      </>
    );
  }, [item, acctLabel, unread, actions, simple, cards, showDates]);

  const controls = useMemo(() => {
    const preview = <MailboxPreviewButton key="preview" layout="alias" rowId={item.id} aliasId={item.id}
      expanded={expanded} onToggle={(button) => actions.current.toggleLatestPreview(item, button)} />;
    if (pending) return <>{preview}</>;
    return (
      <>
        <MailboxReadButton layout="alias" unread={unread} onClick={() => actions.current.openInbox(item.address, false)} />
        {preview}

        <MailboxOtpButton key={item.address} resolveValue={() => actions.current.resolveOtpCopy(item)} />
        <ImapCopyButton key={`imap-${item.address}`} item={item} />
        <MailboxVaultButton onClick={() => actions.current.setVaultTarget(item)} />

        <MailRowMenu id={item.id} label={`更多操作 · ${item.address}`}>
          {() => (
            <>
              <MailboxInfo item={item} account={acctLabel} />
              <DropdownMenuItem onSelect={() => {
                const trigger = document.getElementById(`alias-more-${item.id}`);
                if (trigger) actions.current.toggleLatestPreview(item, trigger);
              }}>
                <MorphIcon icon={expanded ? EyeOff : Eye} size={14} className="size-3.5" strokeWidth={1.7} />
                {expanded ? '收起最新来信' : '预览最新来信'}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => actions.current.handleCopyOtp(item)}>
                <Copy className="size-3.5" strokeWidth={1.7} />
                复制取码
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => actions.current.handleCopyView(item)}>
                <Link2 className="size-3.5" strokeWidth={1.7} />
                复制查看链接
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => actions.current.setVaultTarget(item)}>
                <Star className="size-3.5" strokeWidth={1.7} />
                移入自用收藏
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {hasImapCredentials(item) ? (
                <DropdownMenuItem onClick={() => actions.current.handleCopyImap(item)}>
                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                  复制 IMAP 格式
                </DropdownMenuItem>
              ) : null}
              {hasLegacyDirectLink(item) ? (
                <DropdownMenuItem
                  onClick={() =>
                    actions.current.copyWithFeedback(
                      formatLegacyDirectLink(item),
                      '已复制旧直达链接'
                    )
                  }
                >
                  <Link2 className="size-3.5" strokeWidth={1.7} />
                  复制旧直达链接
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={() => actions.current.setLabelTarget(item)}>
                编辑邮箱标签
              </DropdownMenuItem>
              <DropdownMenuCheckboxItem
                checked={item.enabled}
                onCheckedChange={() => actions.current.handleToggleEnabled(item)}
              >
                启用邮箱
              </DropdownMenuCheckboxItem>
              <DropdownMenuItem
                onClick={() => actions.current.navigate(`/accounts/${item.account_id}`)}
              >
                管理所属主号
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>凭证管理 · 轮换会使原凭证失效</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => actions.current.handleRotate(item, 'key')}>
                <KeyRound className="size-3.5" strokeWidth={1.7} />
                轮换 API Key
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => actions.current.handleRotate(item, 'credentials')}>
                轮换整套凭证
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() => actions.current.setDeleteTarget(item)}
              >
                <Trash2 className="size-3.5" strokeWidth={1.7} />
                删除邮箱
              </DropdownMenuItem>
            </>
          )}
        </MailRowMenu>
      </>
    );
  }, [item, expanded, unread, acctLabel, actions, pending]);

  return (
    <TableRow
      inert={deleting}
      tabIndex={0}
      onFocus={activate}
      onPointerEnter={activate}
      onKeyDown={(event) => actions.current.handleListKeyDown(event, item)}
      onClick={(event) => {
        if (busyBatch || !shouldToggleMailPreview(event)) return;
        event.currentTarget.focus({ preventScroll: true });
        actions.current.toggleLatestPreview(item, event.currentTarget);
      }}
      aria-label={`邮箱 ${item.address}`}
      data-alias-row={item.id}
      data-expanded={expanded || undefined}
      data-preview-disabled={!deleting && busyBatch ? 'true' : undefined}
      data-state={checked ? 'selected' : undefined}
      data-unread={unread > 0 ? 'true' : undefined}
    >
      {simple ? <TableCell className="mail-col-check" /> :
        <MailboxCheckCell address={item.address} checked={checked} expanded={expanded} disabled={busyBatch}
          onChange={checked => actions.current.toggleOne(item.id, checked)} />}
      {details}
      <TableCell className="mail-col-actions pr-4 sm:pr-5">
        <div className="mail-actions">
          {controls}
        </div>
      </TableCell>
    </TableRow>
  );
});

type AliasPreviewControls = {
  toggleLatestPreview: AliasRowActions['toggleLatestPreview'];
  close: (id?: number) => void;
};

// Keep column measurement and fold updates local to the table. The header
// stays mounted and the page can still dismiss a preview on navigation.
function AliasPreviewTable({ items, controls, hasImap, retaining, header, renderRows }: {
  items: AliasItem[];
  controls: React.Ref<AliasPreviewControls>;
  hasImap: boolean;
  retaining: boolean;
  header: React.ReactNode;
  renderRows: (preview: ReturnType<typeof useMailboxPreview>) => React.ReactNode;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const preview = useMailboxPreview(items, reducedMotion);
  const { toggleLatestPreview, closeLatestPreview, expandedAliasId } = preview;
  useImperativeHandle(controls, () => ({
    toggleLatestPreview,
    close(id?: number) {
      if (id === undefined || id === expandedAliasId) closeLatestPreview();
    },
  }), [toggleLatestPreview, closeLatestPreview, expandedAliasId]);

  return (
    <Table className="mail-table aliases-table" data-imap={hasImap || undefined}>
      <TableHeader ref={preview.headerRef}>{header}</TableHeader>
      <TableBody inert={retaining} data-pending={retaining || undefined}>
        {renderRows(preview)}
      </TableBody>
    </Table>
  );
}

export function AliasesPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [initialParams] = useState(() => parseAliasSearchParams(searchParams));
  const { openInbox, copyWithFeedback, refreshUnread, refreshVaultUnread, inboxTarget, sessionGen, sseConnected } = useAuthCore();
  const unreadMap = useUnreadMap();
  const [accounts, setAccounts] = useState<Account[]>(() => api.peekDirectory().accounts ?? []);
  const [request, setRequest] = useState<AliasRequest>({
    filter: initialParams.filter ?? (location.state?.quickFilter === 'unread' ? 'unread' : 'all'),
    accountId: initialParams.accountId,
    query: initialParams.q,
    page: initialParams.page,
  });
  const [result, setResult] = useState<AliasResult | null>(() => {
    const data = api.peekAliases(aliasQuery(request));
    return data ? { request, sessionGen, data } : null;
  });
  const initialRequest = useRef(request);
  const { accountId: acctIdNum, query: activeQuery, filter: quickFilter, page } = request;
  const scoped = result?.sessionGen === sessionGen ? result : null;
  const current = scoped?.request === request ? scoped : null;
  const data = current && 'data' in current ? current.data : null;
  const loadError = current && 'error' in current ? current.error : null;
  const loading = !current;
  const visibleItems = data?.items ?? EMPTY_ITEMS;
  // Retain the old layout only for painting. Selection, exports, shortcuts and
  // preview warmup must still operate strictly on the committed request.
  const paintedItems = loading && scoped && 'data' in scoped ? scoped.data.items : visibleItems;
  const retaining = Boolean(loading && scoped && 'data' in scoped);
  const tablePanel = useRef<HTMLDivElement>(null);
  useListTransition(tablePanel, loading ? null : JSON.stringify([quickFilter, acctIdNum, page, activeQuery]), 'tbody');
  const total = data?.pagination.total ?? 0;
  const hasMore = data?.pagination.has_more ?? false;
  const [queryInput, setQueryInput] = useState(initialParams.q);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const [copyBusy, setBusy] = useState(false);
  // An issued delete can outlive the query and its progress display.
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<number> | null>(null);
  const [tagOpen, setTagOpen] = useState(false);
  const [tagBusy, setTagBusy] = useState(false);
  const [retryLabel, setRetryLabel] = useState('');
  const busyBatch = tagBusy || copyBusy || deletingIds !== null;
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [vaultTarget, setVaultTarget] = useState<AliasItem | null>(null);
  const [labelTarget, setLabelTarget] = useState<AliasItem | null>(null);
  const [rotation, setRotation] = useState<RotationTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AliasItem | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const modals = useLazyModals(modalLoaders, {
    blocked: Boolean(tagOpen || vaultTarget || labelTarget || rotation || deleteTarget || batchDeleteOpen),
  });
  const reqSeq = useRef(0);
  const otpCopySeq = useRef(0);

  const reloadRef = useRef<(() => Promise<void>) | null>(null);
  const [accountError, setAccountError] = useState('');
  const [accountRevision, setAccountRevision] = useState(0);
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api.listAccounts(signal).then((list) => {
      if (signal.aborted) return;
      setAccounts(previous => reconcileAliasItems(previous, list));
      setAccountError('');
    }).catch((err) => {
      if (!signal.aborted) setAccountError(err instanceof Error && err.message ? err.message : '主号列表加载失败');
    });
    const onFocus = () => setAccountRevision((n) => n + 1);
    window.addEventListener('focus', onFocus);
    return () => {
      controller.abort();
      window.removeEventListener('focus', onFocus);
    };
  }, [sessionGen, accountRevision]);

  // The summary covers all external addresses. On the unfiltered list it
  // supplies the exact badge and tab counts without fetching 30 rows again.
  // A changed off-page address can affect a filtered result or its membership.
  const summary = useMemo(() => Object.entries(unreadMap).filter(([, entry]) => entry.unread > 0), [unreadMap]);
  const fullList = quickFilter === 'all' && !activeQuery && acctIdNum === null;
  const unreadKey = useMemo(() => fullList && sseConnected ? '' : JSON.stringify(summary.map(
    ([address, entry]) => [address, entry.unread]
  )), [summary, fullList, sseConnected]);
  const lastSummary = useRef(unreadMap);
  useLayoutEffect(() => {
    if (lastSummary.current === unreadMap) return;
    lastSummary.current = unreadMap;
    if (!fullList || !data) return;
    setResult(prev => {
      if (!prev || !('data' in prev) || prev.request !== request || prev.sessionGen !== sessionGen) return prev;
      const { items, counts } = prev.data;
      if (!counts || summary.length > counts.all) return prev;
      const next = items.map(item => {
        const unread = unreadMap[item.address.toLowerCase()]?.unread ?? 0;
        return unread === item.unread ? item : { ...item, unread };
      });
      if (counts.unread === summary.length && next.every((row, i) => row === items[i])) return prev;
      return { ...prev, data: { ...prev.data, items: next, counts: { ...counts, unread: summary.length } } };
    });
  }, [fullList, unreadMap, summary, data, request, sessionGen]);
  const reading = Boolean(inboxTarget);
  useAliasMailRefresh(visibleItems, async () => { await reloadRef.current?.(); }, {
    request, unreadKey, paused: reading || loading || refreshing, interrupted: reading && refreshing,
    applyDelivery(address, event) {
      if (!fullList || !visibleItems.some(item => item.id === event.alias_id &&
          item.account_id === event.account_id && item.address.toLowerCase() === address)) return false;
      setResult(prev => {
        if (!prev || !('data' in prev) || prev.request !== request || prev.sessionGen !== sessionGen) return prev;
        const items = prev.data.items.map(item => {
          if (item.id !== event.alias_id || item.address.toLowerCase() !== address ||
              Date.parse(item.latest_received_at || '') >= event.received_ms) return item;
          return { ...item, latest_received_at: new Date(event.received_ms).toISOString() };
        });
        return { ...prev, data: { ...prev.data, items } };
      });
      return true;
    },
  });
  useLayoutEffect(() => {
    // A silent request started before the drawer opened must not move the active row.
    if (reading && refreshing && data) {
      reqSeq.current++;
      setRefreshing(false);
    }
  }, [reading, refreshing, data]);
  const reloadLatest = () => reloadRef.current?.();
  const refresh = () => {
    api.invalidateDirectory();
    setAccountRevision((n) => n + 1);
    void refreshUnread();
    if (data) void reloadLatest();
    else setRequest({ filter: quickFilter, accountId: acctIdNum, query: activeQuery, page });
  };

  // Each intent owns a distinct request, including A → B → A within the debounce window.
  useLayoutEffect(() => {
    let timer: number | undefined;
    let controller: AbortController | undefined;
    const load = async (silent = false) => {
      const seq = ++reqSeq.current;
      controller?.abort();
      controller = new AbortController();
      try {
        setRefreshing(silent);
        const aliases = await api.listAliases({
          reuse: !silent && request === initialRequest.current,
          signal: controller.signal,
          ...aliasQuery(request),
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
        const commit = () => setResult(prev => {
          if (prev?.sessionGen !== sessionGen || !('data' in prev)) return { request, sessionGen, data: aliases };
          if (prev.request === request && prev.data === aliases) return prev;
          const items = reconcileAliasItems(prev.data.items, aliases.items);
          return { request, sessionGen, data: { ...aliases, items } };
        });
        // Keep the indicator and keystrokes responsive while React reconciles
        // rows. Silent refreshes must still finish before the next live poll.
        if (silent) commit();
        else startTransition(commit);
      } catch (err) {
        if (seq !== reqSeq.current) return;
        const error = err instanceof Error && err.message ? err.message : '加载邮箱列表失败';
        setResult((prev) =>
          silent && prev?.request === request && prev.sessionGen === sessionGen && 'data' in prev ? prev : { request, sessionGen, error }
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
      controller?.abort();
      window.clearTimeout(timer);
      reloadRef.current = null;
    };
  }, [request, sessionGen]);

  // A same-page link or Back/Forward can change the URL without remounting this page.
  const previousSearch = useRef(location.search);
  useLayoutEffect(() => {
    if (previousSearch.current !== location.search) {
      previousSearch.current = location.search;
      const incoming = parseAliasSearchParams(searchParams);
      if (incoming.q !== activeQuery) setQueryInput(incoming.q);
      const filter = incoming.filter ?? 'all';
      if (filter !== quickFilter || incoming.q !== activeQuery || incoming.accountId !== acctIdNum || incoming.page !== page) {
        setRequest({ filter, query: incoming.q, accountId: incoming.accountId, page: incoming.page });
      }
      return;
    }

    const next = new URLSearchParams(searchParams);
    const setOrDelete = (key: string, value: string) => {
      if (value) next.set(key, value);
      else next.delete(key);
    };
    setOrDelete('q', activeQuery);
    setOrDelete('account', acctIdNum === null ? '' : String(acctIdNum));
    setOrDelete('filter', quickFilter === 'all' ? '' : quickFilter);
    setOrDelete('page', page > 0 ? String(page) : '');
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true });
    }
  }, [activeQuery, acctIdNum, page, quickFilter, location.search, searchParams, setSearchParams]);

  const changeQuery = (input: string) => {
    setQueryInput(input);
    const query = input.trim();
    if (query !== activeQuery) setRequest({ filter: quickFilter, accountId: acctIdNum, query, page: 0, debounce: true });
  };

  const applyQueryNow = () => {
    if (!data || page !== 0) setRequest({ filter: quickFilter, accountId: acctIdNum, query: activeQuery, page: 0 });
  };

  const clearQuery = () => {
    setQueryInput('');
    setRequest({ filter: quickFilter, accountId: acctIdNum, query: '', page: 0 });
    document.getElementById('aliases-search')?.focus();
  };

  const accountMap = useMemo(() => {
    const m = new Map<number, Account>();
    for (const a of accounts) m.set(a.id, a);
    return m;
  }, [accounts]);

  const setQuickFilter = (filter: QuickFilter) => {
    if (filter !== quickFilter) setRequest({ filter, accountId: acctIdNum, query: activeQuery, page: 0 });
  };

  // Carry only IDs across pages. A filter or session change starts a new selection.
  useLayoutEffect(() => {
    setSelectedIds(previous => previous.size ? new Set() : previous);
    setTagOpen(false);
    setRetryLabel('');
  }, [activeQuery, quickFilter, acctIdNum, sessionGen]);

  const visibleKey = useMemo(() => visibleItems.map((item) => item.id).join(','), [visibleItems]);
  const view = useMemo(() => ({ request, visibleKey }), [request, visibleKey]);
  const latestView = useRef<typeof view | null>(null);
  useLayoutEffect(() => {
    setTagOpen(false);
    setRotation(null);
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
    setRetryLabel('');
    setSelectedIds(prev => {
      const next = new Set(prev);
      for (const { id } of visibleItems) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };
  const toggleOne = (id: number, checked: boolean) => {
    if (busyBatch) return;
    setRetryLabel('');
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const warmupUnread = useCallback(
    (item: AliasItem) => item.unread ?? unreadMap[item.address.toLowerCase()]?.unread ?? 0,
    [unreadMap]
  );
  useUnreadPreviewWarmup(visibleItems, sessionGen, warmupUnread, warmupAliasId, tablePanel);

  const previewRef = useRef<AliasPreviewControls>(null);
  const toggleLatestPreview: AliasRowActions['toggleLatestPreview'] = (item, trigger) =>
    previewRef.current?.toggleLatestPreview(item, trigger);

  useLayoutEffect(() => {
    otpCopySeq.current++;
    previewRef.current?.close();
  }, [request, quickFilter, location.key, sessionGen]);

  const copyAddress = (address: string) => {
    otpCopySeq.current++;
    return copyWithFeedback(address, '邮箱地址已复制');
  };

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
      adjacentMailbox(event.currentTarget, key === 'arrowdown' ? 'ArrowDown' : 'ArrowUp')?.focus();
      return;
    }
    if (key === 'enter' && !event.repeat) {
      event.preventDefault();
      openInbox(item.address, false);
      return;
    }
    if (key === 'c' && !event.repeat) {
      event.preventDefault();
      void copyAddress(item.address);
      return;
    }
    if (key === 'o') {
      event.preventDefault();
      if (!event.repeat) toggleLatestPreview(item, event.currentTarget);
    }
  };

  const resolveOtpCopy = async (item: AliasItem): Promise<string | null> => {
    // A newer copy from another row or the menu takes precedence over a slow link request.
    const attempt = ++otpCopySeq.current;
    const active = () => attempt === otpCopySeq.current && isCurrentPage();
    try {
      const link = await api.getViewLink(item.address);
      if (!active()) return null;
      const address = item.address.trim().toLowerCase();
      if (!address || typeof link.address !== 'string' || link.address.trim().toLowerCase() !== address) {
        toast.error('取码链接与当前邮箱不匹配，未复制');
        return null;
      }
      // getViewLink returns the site origin when both short URL fields are missing.
      const usableUrl = (value: string) => {
        const url = value.trim();
        return url.replace(/\/+$/, '') === window.location.origin ? '' : url;
      };
      const shortOtpUrl = link.short_code ? usableUrl(link.short_otp_url ?? '') : '';
      const otpUrl = shortOtpUrl || usableUrl(resolveAbsoluteUrl(item.otp_url_path));
      if (!otpUrl) {
        toast.error('未获取到取码链接');
        return null;
      }
      return `${item.address}----${otpUrl}`;
    } catch (err) {
      if (active()) toast.error(err instanceof Error ? err.message : '获取取码链接失败');
      return null;
    }
  };

  const handleCopyOtp = async (item: AliasItem) => {
    const value = await resolveOtpCopy(item);
    if (value && isCurrentPage()) await copyWithFeedback(value, '已复制取码链接');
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
        picked || (await api.listAllAliases({ filter: quickFilter, accountId: acctIdNum, query: activeQuery }));
      if (!inScope()) return null;
      if (targets.length === 0) {
        toast.info(
          scope === 'visible' ? '当前页为空，没有可导出的邮箱' : '当前没有可导出的邮箱'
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
  }, [acctIdNum, activeQuery, quickFilter, copyWithFeedback, deletingIds, isCurrent, isCurrentPage, selectedVisibleItems, setBusyBatch, visibleItems]);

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
          : await api.listAllAliases({ filter: quickFilter, accountId: acctIdNum, query: activeQuery });
      if (!inScope()) return;
      const eligible = targets.filter(hasImapCredentials);
      if (eligible.length === 0) {
        toast.info(
          scope === 'visible'
            ? '当前页没有完整 IMAP 凭证'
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
    setSelectedIds(prev => new Set([...prev].filter(id => !ids.has(id))));
    setResult((prev) => {
      if (!prev || !('data' in prev)) return prev;
      const remaining = prev.data.items.filter((item) => !ids.has(item.id));
      if (remaining.length === prev.data.items.length) return prev;
      const removed = prev.data.items.length - remaining.length;
      const pagination = prev.data.pagination;
      return {
        ...prev,
        data: {
          ...prev.data,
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
    previewRef.current?.close(movedItem.id);
    removeAliases(new Set([movedItem.id]));
    toast.success('已移入自用收藏');
    setVaultTarget((current) => current === vaultTarget ? null : current);
    void refreshVaultUnread();
    refreshUnread();
    reloadLatest();
  };

  const applyLabels = async (label: string) => {
    if (!label) throw new Error('请输入要统一设置的标签');
    if (busyBatch || !isCurrent()) throw new Error('列表已更新，请重新核对');
    const ids = [...selectedIds];
    const update = startTask('批量修改标签', `${ids.length} 个外部邮箱`);
    const failed = new Set<number>();
    let completed = 0;
    setTagBusy(true);
    setBatchProgress({ label: '正在修改标签', completed: 0, total: ids.length });
    try {
      for (const id of ids) {
        if (!isCurrent()) break;
        try {
          await api.patchAlias(id, { label });
        } catch {
          failed.add(id);
        }
        completed++;
        if (isCurrent()) setBatchProgress({ label: '正在修改标签', completed, total: ids.length });
        update({ state: 'running', progress: { completed, total: ids.length }, summary: `已处理 ${completed} / ${ids.length}` });
      }
      const summary = `成功 ${completed - failed.size} 个 · 失败 ${failed.size} 个 · 未提交 ${ids.length - completed} 个`;
      update({ state: completed < ids.length ? 'verify' : failed.size ? 'failed' : 'done', summary, progress: { completed, total: ids.length } });
      if (!isCurrent()) return;
      setSelectedIds(failed);
      setRetryLabel(failed.size ? label : '');
      if (failed.size) toast.error(summary + '，仅保留失败项供重试');
      else toast.success(summary);
      reloadLatest();
    } finally {
      if (isCurrent()) setBatchProgress(null);
      setTagBusy(false);
    }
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

  // Keep tab widths stable in flight only when the search scope is unchanged.
  const priorCounts = scoped && 'data' in scoped && scoped.request.accountId === acctIdNum &&
    scoped.request.query === activeQuery ? scoped.data.counts : undefined;
  const quickOptions = ([
    ['all', '全部', 'stack'], ['unread', '有未读', 'unread'],
    ['custom', '自建域名', 'tray'], ['icloud', 'iCloud', 'cloud'],
  ] as const).map(([value, label, art]) => ({
    value, label,
    count: data?.counts?.[value] ?? priorCounts?.[value] ?? '—',
    art: art === 'cloud' ? <AccountMark name="iCloud" custom={false} /> : <MailArtwork kind={art} />,
  }));
  const hasPageItems = visibleItems.length > 0;
  const rangeStart = hasPageItems ? page * PAGE_SIZE + 1 : 0;
  const rangeEnd = hasPageItems ? page * PAGE_SIZE + visibleItems.length : 0;
  const hasExactTotal = total >= rangeEnd && (!hasMore || total > rangeEnd);

  const hasFilters = quickFilter !== 'all' || Boolean(activeQuery) || acctIdNum !== null;
  const resetFilters = () => {
    setQueryInput('');
    setRequest({ filter: 'all', accountId: null, query: '', page: 0 });
    document.getElementById('aliases-search')?.focus();
  };
  const emptyTitle = quickFilter === 'unread'
    ? '当前范围内没有未读邮件'
    : quickFilter === 'custom'
      ? '暂无匹配的自建域名邮箱'
      : quickFilter === 'icloud'
        ? '暂无匹配的 iCloud 邮箱'
        : activeQuery ? '未找到匹配的邮箱'
          : acctIdNum !== null ? '该主号下暂无隐私邮箱' : '暂无外部隐私邮箱';
  const emptyDesc = activeQuery
    ? `没有与「${activeQuery}」匹配的结果，试试更短的关键词或重置筛选。`
    : hasFilters
      ? '可切换筛选条件或重置筛选查看所有外部邮箱。'
      : '新建一个隐私邮箱地址，来信会实时同步并支持快速取码。';

  // Capture only committed callbacks. A retained row must never see an
  // unfinished render's query while the user switches filters or previews.
  const actions: AliasRowActions = {
    copyAddress, handleListKeyDown, toggleLatestPreview, toggleOne, openInbox, copyWithFeedback,
    resolveOtpCopy, handleCopyOtp, handleCopyView, handleCopyImap, handleToggleEnabled,
    handleRotate, setVaultTarget, setLabelTarget, setDeleteTarget, navigate,
  };
  const rowActions = useRef(actions);
  useLayoutEffect(() => { rowActions.current = actions; });

  return (
    <>
      <PageTopbar
        title={<span className="aliases-page-title">外部邮箱</span>}
        badge={scoped && 'data' in scoped && <span className="op-count-badge hidden sm:inline-flex"
          aria-busy={loading}>{scoped.data.pagination.total}</span>}
        flush
        actions={
          <>
            <ConsoleRefresh
              label="刷新列表"
              busy={loading || refreshing}
              onClick={refresh}
              disabled={refreshing}
              variant="ghost" size="sm"
            />

            <Button
              type="button"
              size="sm"
              className="aliases-create"
              aria-label="新建邮箱"
              aria-busy={modals.slowTrigger === 'topbar-alias' || undefined}
              aria-disabled={
                modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-alias'
                  ? true
                  : undefined
              }
              {...modals.preload('alias')}
              onClick={() => void modals.open('alias', 'topbar-alias')}
            >
              {modals.slowTrigger === 'topbar-alias' ? (
                <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
              ) : (
                <Plus className="size-3.5" strokeWidth={1.7} />
              )}
              <span className="hidden sm:inline">
                {modals.slowTrigger === 'topbar-alias' ? '加载中…' : '新建邮箱'}
              </span>
              <span className="hidden min-[410px]:inline sm:hidden">
                {modals.slowTrigger === 'topbar-alias' ? '加载中' : '新建'}
              </span>
            </Button>

            <DropdownMenu key={data ? 'ready' : 'pending'}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="批量导出与更多操作"
                  disabled={!data || !total || busyBatch}
                >
                  <MoreHorizontal className="size-4" strokeWidth={1.7} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuLabel className="tabular-nums">
                  当前页（{visibleItems.length} 条）
                </DropdownMenuLabel>
                <DropdownMenuItem
                  disabled={visibleItems.length === 0}
                  onClick={() => handleBatchCopy('otp', 'visible', false)}
                >
                  <Copy className="size-3.5" strokeWidth={1.7} />
                  当前页取码 ({visibleItems.length})
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={visibleImapCount === 0}
                  onClick={() => handleBatchImap('visible')}
                >
                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                  当前页 IMAP ({visibleImapCount})
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={visibleItems.length === 0}
                  onClick={() => handleBatchCopy('view', 'visible', false)}
                >
                  <Link2 className="size-3.5" strokeWidth={1.7} />
                  当前页查看链接 ({visibleItems.length})
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={visibleItems.length === 0}
                  onClick={() => handleBatchCopy('otp', 'visible', true)}
                >
                  <Download className="size-3.5" strokeWidth={1.7} />
                  导出当前页 TXT ({visibleItems.length})
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="tabular-nums">
                  {hasExactTotal ? `跨页筛选结果（共 ${total} 条）` : '跨页全部'}
                </DropdownMenuLabel>
                <DropdownMenuItem onClick={() => handleBatchCopy('otp', 'all', false)}>
                  <Copy className="size-3.5" strokeWidth={1.7} />
                  跨页复制取码 {hasExactTotal ? `(${total})` : null}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleBatchImap('all')}>
                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                  跨页复制 IMAP {hasExactTotal ? `(${total})` : null}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleBatchCopy('view', 'all', false)}>
                  <Link2 className="size-3.5" strokeWidth={1.7} />
                  跨页复制查看链接 {hasExactTotal ? `(${total})` : null}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleBatchCopy('otp', 'all', true)}>
                  <Download className="size-3.5" strokeWidth={1.7} />
                  导出跨页结果 TXT {hasExactTotal ? `(${total})` : null}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />

      <div className="mail-page aliases-page aliases-flush-page console-list-page"
        data-route-ready={data ? 'aliases' : undefined}>
        <div className="op-toolbar-strip">
          <div className="aliases-search-row flex flex-wrap items-center gap-2">
            <ConsoleStats<QuickFilter>
              label="筛选外部邮箱"
              controls={ALIASES_TABLE_ID}
              value={quickFilter}
              options={quickOptions}
              unit=""
              onChange={setQuickFilter}
            />
            <SearchableSelect
              className="console-account-select op-searchable-select"
              options={filterItems}
              disabled={accounts.length === 0 && acctIdNum === null}
              label="按主号筛选邮箱"
              value={acctIdNum === null ? 'all' : String(acctIdNum)}
              onValueChange={(val: string) => {
                const accountId = val === 'all' ? null : Number(val);
                setRequest({ filter: quickFilter, accountId, query: activeQuery, page: 0 });
              }}
              placeholder="筛选主号…"
            />
            <ConsoleSearch id="aliases-search" label="搜索邮箱地址、邮箱标签或主号"
              className="flex-1 sm:max-w-[340px]" placeholder="搜索邮箱…" value={queryInput}
              onChange={changeQuery} onClear={clearQuery} onSubmit={applyQueryNow} />

            <div className="aliases-toolbar-meta ml-auto hidden shrink-0 items-center gap-2 md:flex">
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    className="aliases-shortcuts-trigger size-[var(--console-control-height)]"
                    aria-label="键盘快捷键说明"
                    title="键盘快捷键"
                  >
                    <Keyboard className="size-4" strokeWidth={1.7} />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-60 p-3">
                  <div className="aliases-shortcuts-pop">
                    <p className="aliases-shortcuts-pop-title">键盘快捷键</p>
                    <dl className="aliases-shortcuts-pop-list">
                      {LIST_SHORTCUTS.map((shortcut) => (
                        <div key={shortcut.label} className="aliases-shortcuts-pop-row">
                          <dt>{shortcut.label}</dt>
                          <dd>
                            <kbd className="aliases-kbd">{shortcut.keys}</kbd>
                          </dd>
                        </div>
                      ))}
                      <ListHoverPill tag="div" selector=".aliases-shortcuts-pop-row" />
                    </dl>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          </div>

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
        {selectedIds.size > 0 ? (
          <div className="mail-batch-bar" role="region" aria-label="批量操作">
            <div className="mail-batch-bar__left">
              <span className="mail-batch-bar__info">共选 {selectedIds.size} 个 · 本页 {selectedVisibleIds.length} 个</span>
              <Button size="xs" variant="outline" disabled={busyBatch || !ready} onClick={() => setTagOpen(true)}>
                {retryLabel ? '重试标签' : '批量标签'} ({selectedIds.size})
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => { setSelectedIds(new Set()); setRetryLabel(''); }}
                disabled={busyBatch}
              >
                取消选择
              </Button>
            </div>
            {selectedVisibleIds.length > 0 && <div className="mail-batch-bar__actions" key={selectedVisibleIds.join(',')}>
              <span className="text-xs font-medium whitespace-nowrap text-[var(--op-text-2)]">仅本页</span>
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
                删除本页勾选 ({selectedVisibleIds.length})
              </Button>
            </div>}
          </div>
        ) : null}

        {/* Full-Bleed Table Panel */}
        <div id={ALIASES_TABLE_ID} ref={tablePanel} aria-busy={loading} className="console-list-panel flex-1">
          <div className="mail-mobile-select">
            <Checkbox
              checked={allSelected ? true : someSelected ? 'indeterminate' : false}
              disabled={busyBatch || visibleItems.length === 0}
              onCheckedChange={(v) => toggleAll(v === true)}
              aria-label="全选当前页"
            />
            <span>全选当前页</span>
            <span className="mail-mobile-select-count">共选 {selectedIds.size} 个 · 本页 {selectedVisibleIds.length} 个</span>
          </div>

          <AliasPreviewTable
            items={visibleItems}
            controls={previewRef}
            hasImap={paintedItems.some(hasImapCredentials)}
            retaining={retaining}
            header={
              <TableRow>
                <TableHead className="mail-col-check w-11 pl-4 sm:pl-5">
                  <Checkbox
                    checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                    disabled={busyBatch || visibleItems.length === 0}
                    onCheckedChange={(v) => toggleAll(v === true)}
                    aria-label="全选当前页"
                  />
                </TableHead>
                <TableHead className="mail-col-address">邮箱地址</TableHead>
                <TableHead className="mail-col-account">所属主号<span className="alias-inline-time sr-only"> / 最新来信</span></TableHead>
                <TableHead className="mail-col-created">创建时间</TableHead>
                <TableHead className="mail-col-accessed">最近调用</TableHead>
                <TableHead className="mail-col-latest">最新来信</TableHead>
                <TableHead className="mail-col-status">同步状态</TableHead>
                <TableHead className="mail-col-actions pr-4 text-right sm:pr-5">操作</TableHead>
              </TableRow>
            }
            renderRows={({ colSpan, expandedAliasId, renderPreview }) => (
              loading && !retaining ? (
                Array.from({ length: 8 }).map((_, i) => (
                  <TableRow key={i} className="mail-empty-row">
                    <TableCell colSpan={colSpan} className="px-5 py-3.5">
                      <Skeleton className="h-5 w-full" />
                    </TableCell>
                  </TableRow>
                ))
              ) : loadError ? (
                <TableRow className="mail-empty-row">
                  <TableCell colSpan={colSpan} className="py-16 text-center text-[13px]">
                    <div className="flex flex-col items-center gap-2">
                      <span role="alert" className="max-w-full break-all whitespace-normal">{loadError}</span>
                      <Button type="button" variant="outline" size="xs" onClick={refresh}>重试</Button>
                    </div>
                  </TableCell>
                </TableRow>
              ) : paintedItems.length === 0 ? (
                <TableRow className="mail-empty-row">
                  <TableCell colSpan={colSpan} className="aliases-empty-cell">
                    <div className="aliases-empty">
                      <span className="aliases-empty-icon" aria-hidden="true">
                        {hasFilters ? (
                          <SearchX className="size-5" strokeWidth={1.7} />
                        ) : (
                          <MailPlus className="size-5" strokeWidth={1.7} />
                        )}
                      </span>
                      <p className="aliases-empty-title">{emptyTitle}</p>
                      <p className="aliases-empty-desc">{emptyDesc}</p>
                      <div className="aliases-empty-actions">
                        {hasFilters ? (
                          <Button type="button" size="sm" onClick={resetFilters}>
                            重置筛选
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            aria-busy={modals.slowTrigger === 'empty-alias' || undefined}
                            aria-disabled={
                              modals.slowTrigger !== null && modals.slowTrigger !== 'empty-alias'
                                ? true
                                : undefined
                            }
                            {...modals.preload('alias')}
                            onClick={() => void modals.open('alias', 'empty-alias')}
                          >
                            {modals.slowTrigger === 'empty-alias' ? (
                              <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                            ) : (
                              <Plus className="size-3.5" strokeWidth={1.7} />
                            )}
                            {modals.slowTrigger === 'empty-alias' ? '加载中…' : '新建邮箱'}
                          </Button>
                        )}
                      </div>
                    </div>
                  </TableCell>
                </TableRow>
              ) : (
                <AliasRows panel={tablePanel} items={paintedItems}>
                  {(actionsReady, cards) => paintedItems.map((item, index) => {
                    const checked = selectedIds.has(item.id);
                    const unread = warmupUnread(item);
                    const acct = accountMap.get(item.account_id);
                    const acctLabel = formatAccountDisplay(acct, item.account_email);
                    const expanded = !retaining && expandedAliasId === item.id;
                    return (
                      <Fragment key={item.id}>
                        <AliasMailboxRow item={item} ready={actionsReady(index)} cards={cards}
                          showDates={!cards && (colSpan === 1 || colSpan === 8)}
                          checked={checked} unread={unread} acctLabel={acctLabel}
                          deleting={!!deletingIds?.has(item.id)} busyBatch={busyBatch} expanded={expanded} actions={rowActions} />
                        {!retaining && renderPreview(item, deletingIds?.has(item.id))}
                      </Fragment>
                    );
                  })}
                </AliasRows>
              )
            )}
          />

          {/* Sticky Bottom Table Footer */}
          <footer className="op-table-footer flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--op-text-3)]">
            <span role="status" className="tabular-nums">
              {data && `第 ${page + 1} 页 · `}
              {!data ? (retaining ? '筛选中，暂显示上次结果…' : loading ? '加载中…' : '加载失败') : !hasPageItems
                ? `共 ${total} 条`
                : hasExactTotal
                  ? `显示 ${rangeStart} - ${rangeEnd} 条，共 ${total} 条`
                  : `显示第 ${rangeStart} - ${rangeEnd} 条`}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 px-2.5 text-[12px]"
                disabled={!data || page === 0}
                onClick={() => setRequest({ filter: quickFilter, accountId: acctIdNum, query: activeQuery, page: page - 1 })}
              >
                上一页
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 px-2.5 text-[12px]"
                disabled={!hasMore}
                onClick={() => setRequest({ filter: quickFilter, accountId: acctIdNum, query: activeQuery, page: page + 1 })}
              >
                下一页
              </Button>
            </div>
          </footer>
        </div>

        {modals.slowTrigger && (
          <span role="status" className="sr-only">
            正在加载弹窗…
          </span>
        )}

        {modals.loaded.alias && (
          <modals.loaded.alias
            open={modals.openKey === 'alias'}
            accounts={accounts}
            {...(acctIdNum === null ? {} : { fixedAccountId: acctIdNum })}
            onOpenChange={(open) => modals.onOpenChange('alias', open)}
            onSuccess={() => reloadLatest()}
          />
        )}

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
          open={tagOpen}
          onOpenChange={setTagOpen}
          title={`修改 ${selectedIds.size} 个邮箱的标签`}
          address={`本页 ${selectedVisibleIds.length} 个 · 其他页 ${selectedIds.size - selectedVisibleIds.length} 个`}
          description="将覆盖所有勾选邮箱的原标签。提交期间请留在当前页面。"
          fieldLabel="新标签"
          initialNote={retryLabel}
          confirmLabel={`确认修改 ${selectedIds.size} 个`}
          progress={batchProgress}
          onSubmit={applyLabels}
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
          title={`删除本页勾选的 ${selectedVisibleIds.length} 个邮箱`}
          description="此操作将永久删除所选的外部隐私邮箱及其邮件记录，不可恢复。"
          confirmLabel="确认删除"
          destructive
          loading={busyBatch}
          onConfirm={handleBatchDelete}
        />
      </div>
    </>
  );
}
