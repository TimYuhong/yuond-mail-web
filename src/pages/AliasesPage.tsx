import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Copy,
  ExternalLink,
  KeyRound,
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
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card, CardFooter } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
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
import JellyRadio from '@/components/JellyRadio';
import { SearchableSelect, SectionCardHeading } from '@/design-system/patterns';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import {
  EmailAddressCell,
  StatusPill,
  SyncStatusBadge,
  UnreadBadge,
} from '../components/MailBadges';
import { NoteModal } from '../components/NoteModal';
import { useAuth } from '../context/AuthContext';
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
import type { Account, AliasItem } from '../lib/types';

const PAGE_SIZE = 30;
const ALIASES_TABLE_ID = 'aliases-table-panel';
const ACCOUNT_FILTER_RADIO_MAX = 6;

interface BatchProgress {
  label: string;
  completed: number;
  total: number;
}

export function AliasesPage() {
  const navigate = useNavigate();
  const { unreadMap, openInbox, copyWithFeedback, refreshUnread } = useAuth();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [items, setItems] = useState<AliasItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [queryInput, setQueryInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const [loading, setLoading] = useState(true);
  const [busyBatch, setBusyBatch] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [vaultTarget, setVaultTarget] = useState<AliasItem | null>(null);
  const [labelTarget, setLabelTarget] = useState<AliasItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AliasItem | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const reqSeq = useRef(0);

  const acctIdNum = selectedAccountId === 'all' ? null : Number(selectedAccountId);
  const latestFilterRef = useRef({ acctIdNum, query: activeQuery, page });
  const latestQueryInputRef = useRef('');
  const loadDataRef = useRef<(silent?: boolean) => void>(() => {});

  const loadData = useCallback(
    async (silent = false) => {
      const paramsSnapshot = { acctIdNum, query: activeQuery, page };
      const seq = ++reqSeq.current;
      if (!silent) setLoading(true);
      try {
        const [aliasRes, acctList] = await Promise.all([
          api.listAliases({
            accountId: paramsSnapshot.acctIdNum,
            query: paramsSnapshot.query,
            limit: PAGE_SIZE,
            offset: paramsSnapshot.page * PAGE_SIZE,
          }),
          api.listAccounts().catch(() => null),
        ]);
        if (seq !== reqSeq.current) return;
        const latest = latestFilterRef.current;
        if (
          latestQueryInputRef.current !== paramsSnapshot.query ||
          latest.acctIdNum !== paramsSnapshot.acctIdNum ||
          latest.query !== paramsSnapshot.query ||
          latest.page !== paramsSnapshot.page
        ) {
          return;
        }
        setItems(aliasRes.items);
        setTotal(aliasRes.pagination.total);
        setHasMore(aliasRes.pagination.has_more);
        if (acctList) setAccounts(acctList);
        const valid = new Set(aliasRes.items.map((x) => x.id));
        setSelectedIds((prev) => {
          const next = new Set<number>();
          prev.forEach((id) => {
            if (valid.has(id)) next.add(id);
          });
          return next;
        });
      } catch (err) {
        if (!silent && seq === reqSeq.current) {
          toast.error(err instanceof Error ? err.message : '加载邮箱列表失败');
        }
      } finally {
        if (seq === reqSeq.current) setLoading(false);
      }
    },
    [acctIdNum, activeQuery, page]
  );

  latestFilterRef.current = { acctIdNum, query: activeQuery, page };
  latestQueryInputRef.current = queryInput.trim();
  loadDataRef.current = loadData;

  const reloadLatest = useCallback(() => {
    if (latestQueryInputRef.current !== latestFilterRef.current.query) {
      setActiveQuery(latestQueryInputRef.current);
      setPage(0);
      return;
    }
    loadDataRef.current(true);
  }, []);

  useEffect(() => {
    loadData(false);
  }, [loadData]);

  useEffect(() => {
    const next = queryInput.trim();
    if (next === activeQuery) return;
    const timer = window.setTimeout(() => {
      setActiveQuery(next);
      setPage(0);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [queryInput, activeQuery]);

  const applyQueryNow = () => {
    setActiveQuery(queryInput.trim());
    setPage(0);
  };

  const clearQuery = () => {
    setQueryInput('');
    setActiveQuery('');
    setPage(0);
  };

  const accountMap = useMemo(() => {
    const m = new Map<number, Account>();
    for (const a of accounts) m.set(a.id, a);
    return m;
  }, [accounts]);

  const selectedImapEligible = useMemo(
    () => items.filter((x) => selectedIds.has(x.id) && hasImapCredentials(x)),
    [items, selectedIds]
  );

  const allSelected = items.length > 0 && selectedIds.size === items.length;
  const someSelected = selectedIds.size > 0 && selectedIds.size < items.length;
  const toggleAll = (checked: boolean) => {
    setSelectedIds(checked ? new Set(items.map((x) => x.id)) : new Set());
  };
  const toggleOne = (id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleCopyOtp = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      const shortOtpUrl = link.short_code ? link.short_otp_url : '';
      const otpUrl = shortOtpUrl || resolveAbsoluteUrl(item.otp_url_path);
      if (!otpUrl) {
        toast.error('未获取到取码链接');
        return;
      }
      await copyWithFeedback(`${item.address}----${otpUrl}`, '已复制取码短链');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取取码链接失败');
    }
  };

  const handleCopyView = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      await copyWithFeedback(link.short_view_url, '已复制 view 链接');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取 view 链接失败');
    }
  };

  const handleCopyImap = async (item: AliasItem) => {
    if (!hasImapCredentials(item)) return;
    await copyWithFeedback(formatImapExportLine(item), '已复制 IMAP 凭证');
  };

  const handleBatchCopy = async (
    kind: 'otp' | 'view',
    scope: 'selected' | 'all',
    exportFile = false
  ) => {
    const picked = scope === 'selected' ? items.filter((x) => selectedIds.has(x.id)) : null;
    setBusyBatch(true);
    try {
      const targets = picked || (await api.listAllAliases({ accountId: acctIdNum, query: activeQuery }));
      if (targets.length === 0) {
        toast.info('当前没有可导出的邮箱');
        return;
      }
      const label = exportFile
        ? '正在导出 TXT'
        : kind === 'otp'
          ? '正在批量复制取码'
          : '正在批量复制 view';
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
        return;
      }
      if (exportFile) {
        downloadTextFile(
          `yuond-mail-${kind}-${new Date().toISOString().slice(0, 10)}.txt`,
          lines.join('\n')
        );
        toast.success(`已导出 ${lines.length} 条${skippedNote}`);
      } else {
        await copyWithFeedback(lines.join('\n'), `已复制 ${lines.length} 条${skippedNote}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量获取短链失败');
    } finally {
      setBusyBatch(false);
      setBatchProgress(null);
    }
  };

  const handleBatchImap = async (scope: 'selected' | 'all') => {
    setBusyBatch(true);
    try {
      const targets =
        scope === 'selected'
          ? items.filter((x) => selectedIds.has(x.id))
          : await api.listAllAliases({ accountId: acctIdNum, query: activeQuery });
      const eligible = targets.filter(hasImapCredentials);
      if (eligible.length === 0) {
        toast.info(scope === 'selected' ? '所选邮箱没有完整 IMAP 凭证' : '当前没有可导出的 IMAP 凭证');
        return;
      }
      await copyWithFeedback(
        eligible.map(formatImapExportLine).join('\n'),
        `已复制 ${eligible.length} 条 IMAP 凭证`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量复制 IMAP 失败');
    } finally {
      setBusyBatch(false);
    }
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBusyBatch(true);
    setBatchDeleteOpen(false);
    setBatchProgress({ label: '正在批量删除', completed: 0, total: ids.length });
    let okCount = 0;
    let failCount = 0;
    for (const [index, id] of ids.entries()) {
      try {
        await api.deleteAlias(id);
        okCount += 1;
      } catch {
        failCount += 1;
      }
      setBatchProgress({ label: '正在批量删除', completed: index + 1, total: ids.length });
    }
    setBatchProgress(null);
    setBusyBatch(false);
    setSelectedIds(new Set());
    if (failCount > 0) {
      toast.warning(`已删除 ${okCount} 个，跳过/失败 ${failCount} 个`);
    } else {
      toast.success(`已删除 ${okCount} 个隐私邮箱`);
    }
    refreshUnread();
    reloadLatest();
  };

  const handleDeleteOne = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteAlias(deleteTarget.id);
      toast.success('已删除隐私邮箱');
      setDeleteTarget(null);
      refreshUnread();
      reloadLatest();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleVaultAdd = async (note: string) => {
    if (!vaultTarget) return;
    await api.addToVault(vaultTarget.address, note);
    toast.success('已移入自用收藏隔离库');
    setVaultTarget(null);
    refreshUnread();
    reloadLatest();
  };

  const handleLabelSave = async (label: string) => {
    if (!labelTarget) return;
    await api.patchAlias(labelTarget.id, { label });
    toast.success('备注标签已更新');
    setLabelTarget(null);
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

  const handleRotate = async (item: AliasItem, mode: 'key' | 'credentials') => {
    try {
      await api.rotateAliasCredential(item.id, mode);
      toast.success(mode === 'credentials' ? '已轮换整套凭证' : '已轮换 API Key');
      reloadLatest();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '轮换失败');
    }
  };

  const filterItems = useMemo(
    () => [
      { value: 'all', label: '全部主号' },
      ...accounts.map((a) => ({ value: String(a.id), label: formatAccountDisplay(a) })),
    ],
    [accounts]
  );

  const batchPct =
    batchProgress && batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <Card className="p-4 sm:p-5">
        <SectionCardHeading
          className="ds-tabular-badge ds-heading-safe"
          title="全部隐私邮箱"
          subtitle="与自用收藏完全隔离；新信到达时未读角标实时刷新"
          badge={`${total} 个`}
          menuLabel="批量操作"
          actions={[
            {
              id: 'copy-all-otp',
              label: '全部取码',
              onSelect: () => handleBatchCopy('otp', 'all', false),
            },
            {
              id: 'copy-all-imap',
              label: '全部 IMAP',
              onSelect: () => handleBatchImap('all'),
            },
            {
              id: 'copy-all-view',
              label: '全部 view',
              onSelect: () => handleBatchCopy('view', 'all', false),
            },
            {
              id: 'export-txt',
              label: '导出 TXT',
              onSelect: () => handleBatchCopy('otp', 'all', true),
              separatorBefore: true,
            },
          ]}
          rightSlot={
            <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" strokeWidth={1.7} />
              新建
            </Button>
          }
        />

        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <form
              className="relative flex min-w-[240px] flex-1 items-center"
              onSubmit={(e) => {
                e.preventDefault();
                applyQueryNow();
              }}
            >
              <Search
                className="pointer-events-none absolute left-3 size-4"
                strokeWidth={1.7}
                style={{ color: 'var(--ds-icon-muted)' }}
              />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜索邮箱地址或备注标签…"
                aria-label="搜索邮箱地址或备注标签"
                className="pl-9 pr-9"
              />
              {queryInput ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="absolute right-1.5"
                  onClick={clearQuery}
                  aria-label="清空搜索"
                >
                  <X className="size-3.5" strokeWidth={1.7} />
                </Button>
              ) : null}
            </form>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  onClick={() => loadData(false)}
                  aria-label="刷新列表"
                >
                  <RefreshCw className="size-4" strokeWidth={1.7} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>刷新列表</TooltipContent>
            </Tooltip>

            {selectedIds.size > 0 ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="tabular-nums"
                  onClick={() => handleBatchCopy('otp', 'selected', false)}
                  disabled={busyBatch}
                >
                  <Copy className="size-3.5" strokeWidth={1.7} />
                  勾选取码 ({selectedIds.size})
                </Button>
                {selectedImapEligible.length > 0 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="tabular-nums"
                    onClick={() => handleBatchImap('selected')}
                    disabled={busyBatch}
                  >
                    <KeyRound className="size-3.5" strokeWidth={1.7} />
                    勾选 IMAP ({selectedImapEligible.length})
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="tabular-nums"
                  onClick={() => handleBatchCopy('view', 'selected', false)}
                  disabled={busyBatch}
                >
                  <ExternalLink className="size-3.5" strokeWidth={1.7} />
                  勾选 view ({selectedIds.size})
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="tabular-nums"
                  onClick={() => setBatchDeleteOpen(true)}
                  disabled={busyBatch}
                >
                  <Trash2 className="size-3.5" strokeWidth={1.7} />
                  批量删除 ({selectedIds.size})
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleBatchCopy('otp', 'all', false)}
                  disabled={busyBatch || total === 0}
                >
                  <Copy className="size-3.5" strokeWidth={1.7} />
                  全部取码
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleBatchImap('all')}
                  disabled={busyBatch || total === 0}
                >
                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                  全部 IMAP
                </Button>
              </>
            )}
          </div>

          {accounts.length > 0 ? (
            accounts.length <= ACCOUNT_FILTER_RADIO_MAX ? (
              <div className="overflow-x-auto pb-1">
                <JellyRadio
                  compact
                  ariaLabel="按主号筛选"
                  value={selectedAccountId}
                  onChange={(val: string | number) => {
                    setSelectedAccountId(String(val));
                    setPage(0);
                  }}
                  items={filterItems.map((opt) => ({ ...opt, ariaControls: ALIASES_TABLE_ID }))}
                />
              </div>
            ) : (
              <div className="w-full max-w-xs">
                <SearchableSelect
                  options={filterItems}
                  value={selectedAccountId}
                  onValueChange={(val: string) => {
                    setSelectedAccountId(val);
                    setPage(0);
                  }}
                  placeholder="筛选主号…"
                />
              </div>
            )
          ) : null}

          {batchProgress ? (
            <div className="space-y-1.5">
              <p className="text-xs tabular-nums" style={{ color: 'var(--ds-text-subtle)' }}>
                {batchProgress.label} {batchProgress.completed} / {batchProgress.total} ({batchPct}%)
              </p>
              <Progress value={batchPct} aria-label={batchProgress.label} />
            </div>
          ) : null}
        </div>
      </Card>

      <Card id={ALIASES_TABLE_ID} className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10 py-2.5 pl-4">
                <Checkbox
                  checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                  onCheckedChange={(v) => toggleAll(v === true)}
                  aria-label="全选当前页"
                />
              </TableHead>
              <TableHead className="py-2.5">隐私邮箱</TableHead>
              <TableHead className="hidden py-2.5 md:table-cell">所属主号</TableHead>
              <TableHead className="hidden py-2.5 whitespace-nowrap xl:table-cell">
                最近调用
              </TableHead>
              <TableHead className="hidden py-2.5 whitespace-nowrap sm:table-cell">
                最新邮件
              </TableHead>
              <TableHead className="hidden py-2.5 whitespace-nowrap lg:table-cell">状态</TableHead>
              <TableHead className="py-2.5 pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && items.length === 0 ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={7} className="py-3.5">
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : items.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={7}
                  className="py-16 text-center text-sm"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  {activeQuery ? '没有匹配的隐私邮箱' : '暂无外部隐私邮箱'}
                </TableCell>
              </TableRow>
            ) : (
              items.map((item) => {
                const checked = selectedIds.has(item.id);
                const unread = unreadMap[item.address.toLowerCase()]?.unread || 0;
                const acctLabel = formatAccountDisplay(
                  accountMap.get(item.account_id),
                  item.account_email
                );
                const imapReady = hasImapCredentials(item);
                const legacyReady = hasLegacyDirectLink(item);
                return (
                  <TableRow key={item.id} data-state={checked ? 'selected' : undefined}>
                    <TableCell className="py-2.5 pl-4">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleOne(item.id, v === true)}
                        aria-label={`选择 ${item.address}`}
                      />
                    </TableCell>
                    <TableCell className="py-2.5">
                      <EmailAddressCell
                        address={item.address}
                        label={item.label}
                        onCopy={(address) => copyWithFeedback(address, '邮箱地址已复制')}
                      />
                    </TableCell>
                    <TableCell className="hidden py-2.5 whitespace-nowrap md:table-cell">
                      <StatusPill tone="blue">{acctLabel}</StatusPill>
                    </TableCell>
                    <TableCell
                      className="hidden py-2.5 text-xs tabular-nums whitespace-nowrap xl:table-cell"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {formatShortTime(item.last_accessed_at)}
                    </TableCell>
                    <TableCell
                      className="hidden py-2.5 text-xs tabular-nums whitespace-nowrap sm:table-cell"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {formatShortTime(item.latest_received_at)}
                    </TableCell>
                    <TableCell className="hidden py-2.5 whitespace-nowrap lg:table-cell">
                      <SyncStatusBadge
                        enabled={item.enabled}
                        status={item.last_sync_status}
                        error={item.last_sync_error}
                      />
                    </TableCell>
                    <TableCell className="py-2.5 pr-4 whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          onClick={() => openInbox(item.address, false)}
                        >
                          <MailOpen className="size-3.5" strokeWidth={1.7} />
                          看信
                          <UnreadBadge count={unread} />
                        </Button>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="hidden sm:inline-flex"
                          onClick={() => handleCopyOtp(item)}
                        >
                          取码
                        </Button>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="hidden sm:inline-flex"
                          onClick={() => handleCopyView(item)}
                        >
                          view
                        </Button>

                        {imapReady ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="hidden xl:inline-flex"
                            onClick={() => handleCopyImap(item)}
                          >
                            IMAP
                          </Button>
                        ) : null}

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-xs"
                              className="hidden sm:inline-flex"
                              onClick={() => setVaultTarget(item)}
                              aria-label="收藏为自用"
                              style={{
                                backgroundColor: 'var(--ds-accent-gold-soft)',
                                borderColor: 'var(--ds-status-warning-border)',
                                color: 'var(--ds-accent-gold)',
                              }}
                            >
                              <Star className="size-3.5" strokeWidth={1.7} />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>移入自用收藏</TooltipContent>
                        </Tooltip>

                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button type="button" variant="ghost" size="icon-xs" aria-label="更多操作">
                              <MoreHorizontal className="size-3.5" strokeWidth={1.7} />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-44">
                            <DropdownMenuItem className="sm:hidden" onClick={() => handleCopyOtp(item)}>
                              <Copy className="size-3.5" strokeWidth={1.7} />
                              复制取码
                            </DropdownMenuItem>
                            <DropdownMenuItem className="sm:hidden" onClick={() => handleCopyView(item)}>
                              <ExternalLink className="size-3.5" strokeWidth={1.7} />
                              复制 view
                            </DropdownMenuItem>
                            <DropdownMenuItem className="sm:hidden" onClick={() => setVaultTarget(item)}>
                              <Star className="size-3.5" strokeWidth={1.7} />
                              移入自用收藏
                            </DropdownMenuItem>
                            <DropdownMenuSeparator className="sm:hidden" />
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
                                <ExternalLink className="size-3.5" strokeWidth={1.7} />
                                复制旧直达链接
                              </DropdownMenuItem>
                            ) : null}
                            <DropdownMenuItem onClick={() => setLabelTarget(item)}>
                              编辑备注标签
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
                            <DropdownMenuItem onClick={() => handleRotate(item, 'key')}>
                              <KeyRound className="size-3.5" strokeWidth={1.7} />
                              轮换 API Key
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => handleRotate(item, 'credentials')}>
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
                );
              })
            )}
          </TableBody>
        </Table>

        <CardFooter
          className="flex items-center justify-between border-t px-4 py-3 text-xs"
          style={{ borderColor: 'var(--ds-border-default)', color: 'var(--ds-text-muted)' }}
        >
          <span className="tabular-nums">
            共 {total} 个 · 第 {page + 1} 页
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={page === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              上一页
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!hasMore}
              onClick={() => setPage((p) => p + 1)}
            >
              下一页
            </Button>
          </div>
        </CardFooter>
      </Card>

      <AliasCreateModal
        open={createOpen}
        accounts={accounts}
        defaultAccountId={acctIdNum}
        onOpenChange={setCreateOpen}
        onSuccess={() => reloadLatest()}
      />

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
        title="编辑备注标签"
        address={labelTarget?.address || ''}
        initialNote={labelTarget?.label || ''}
        description="修改当前外部邮箱的标签备注。"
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
        open={batchDeleteOpen}
        onOpenChange={setBatchDeleteOpen}
        title={`批量删除 ${selectedIds.size} 个邮箱`}
        description="此操作将永久删除所选的外部隐私邮箱及其邮件记录，不可恢复。"
        confirmLabel="确认删除"
        destructive
        loading={busyBatch}
        onConfirm={handleBatchDelete}
      />
    </BlurFade>
  );
}
