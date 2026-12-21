import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  MailOpen,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Star,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card, CardFooter } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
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
import { SectionCardHeading } from '@/design-system/patterns';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { NoteModal } from '../components/NoteModal';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { downloadTextFile, formatAccountDisplay, formatShortTime } from '../lib/format';
import type { Account, AliasItem } from '../lib/types';

const PAGE_SIZE = 30;

export function AliasesPage() {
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
  const [createOpen, setCreateOpen] = useState(false);
  const [vaultTarget, setVaultTarget] = useState<AliasItem | null>(null);
  const [labelTarget, setLabelTarget] = useState<AliasItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AliasItem | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const reqSeq = useRef(0);

  const acctIdNum = selectedAccountId === 'all' ? null : Number(selectedAccountId);

  const loadData = useCallback(
    async (silent = false) => {
      const seq = ++reqSeq.current;
      if (!silent) setLoading(true);
      try {
        const [aliasRes, acctList] = await Promise.all([
          api.listAliases({
            accountId: acctIdNum,
            query: activeQuery,
            limit: PAGE_SIZE,
            offset: page * PAGE_SIZE,
          }),
          api.listAccounts().catch(() => null),
        ]);
        if (seq !== reqSeq.current) return;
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

  useEffect(() => {
    loadData(false);
  }, [loadData]);

  const accountMap = useMemo(() => {
    const m = new Map<number, Account>();
    for (const a of accounts) m.set(a.id, a);
    return m;
  }, [accounts]);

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
      await copyWithFeedback(`${item.address}----${link.short_otp_url}`, '已复制取码短链');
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

  const handleBatchCopy = async (kind: 'otp' | 'view', exportFile = false) => {
    const picked =
      selectedIds.size > 0
        ? items.filter((x) => selectedIds.has(x.id))
        : null;
    setBusyBatch(true);
    try {
      const targets = picked || (await api.listAllAliases({ accountId: acctIdNum, query: activeQuery }));
      if (targets.length === 0) {
        toast.info('当前没有可导出的邮箱');
        return;
      }
      const lines: string[] = [];
      for (let i = 0; i < targets.length; i += 200) {
        const chunk = targets.slice(i, i + 200).map((x) => x.address);
        const res = await api.batchShortLinks(chunk);
        for (const addr of chunk) {
          const entry = res.items[addr.toLowerCase()];
          if (!entry) continue;
          lines.push(kind === 'otp' ? `${entry.address}----${entry.short_otp_url}` : entry.short_view_url);
        }
      }
      if (lines.length === 0) {
        toast.info('未获取到可用短链');
        return;
      }
      if (exportFile) {
        downloadTextFile(
          `yuond-mail-${kind}-${new Date().toISOString().slice(0, 10)}.txt`,
          lines.join('\n')
        );
        toast.success(`已导出 ${lines.length} 条`);
      } else {
        await copyWithFeedback(lines.join('\n'), `已复制 ${lines.length} 条`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量获取短链失败');
    } finally {
      setBusyBatch(false);
    }
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBusyBatch(true);
    let okCount = 0;
    let failCount = 0;
    for (const id of ids) {
      try {
        await api.deleteAlias(id);
        okCount += 1;
      } catch {
        failCount += 1;
      }
    }
    setBusyBatch(false);
    setBatchDeleteOpen(false);
    setSelectedIds(new Set());
    if (failCount > 0) {
      toast.warning(`已删除 ${okCount} 个，跳过/失败 ${failCount} 个`);
    } else {
      toast.success(`已删除 ${okCount} 个隐私邮箱`);
    }
    refreshUnread();
    loadData(true);
  };

  const handleDeleteOne = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteAlias(deleteTarget.id);
      toast.success('已删除隐私邮箱');
      setDeleteTarget(null);
      refreshUnread();
      loadData(true);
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
    loadData(true);
  };

  const handleLabelSave = async (label: string) => {
    if (!labelTarget) return;
    await api.patchAlias(labelTarget.id, { label });
    toast.success('备注标签已更新');
    setLabelTarget(null);
    loadData(true);
  };

  const handleToggleEnabled = async (item: AliasItem) => {
    try {
      await api.patchAlias(item.id, { enabled: !item.enabled });
      toast.success(item.enabled ? '已停用' : '已启用');
      loadData(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleRotate = async (item: AliasItem, mode: 'key' | 'credentials') => {
    try {
      await api.rotateAliasCredential(item.id, mode);
      toast.success(mode === 'credentials' ? '已轮换整套凭证' : '已轮换 API Key');
      loadData(true);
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

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <Card className="p-4 sm:p-5">
        <SectionCardHeading
          title="全部隐私邮箱"
          subtitle="与自用收藏完全隔离；新信到达时未读角标实时刷新"
          badge={`${total} 个`}
          menuLabel="批量操作"
          actions={[
            {
              id: 'copy-all-otp',
              label: selectedIds.size > 0 ? `复制取码 (${selectedIds.size})` : '全部复制取码',
              onSelect: () => handleBatchCopy('otp', false),
            },
            {
              id: 'export-txt',
              label: '导出 TXT',
              onSelect: () => handleBatchCopy('otp', true),
            },
            {
              id: 'copy-view',
              label: selectedIds.size > 0 ? `复制 view (${selectedIds.size})` : '全部复制 view',
              onSelect: () => handleBatchCopy('view', false),
              separatorBefore: true,
            },
          ]}
          rightSlot={
            <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" />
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
                setPage(0);
                setActiveQuery(queryInput.trim());
              }}
            >
              <Search
                className="pointer-events-none absolute left-3 size-4"
                style={{ color: 'var(--ds-icon-muted)' }}
              />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜索邮箱地址或备注标签…"
                aria-label="搜索邮箱地址或备注标签"
                className="pl-9 pr-16"
              />
              {queryInput !== activeQuery ? (
                <Button type="submit" size="xs" className="absolute right-1.5">
                  搜索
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
                  <RefreshCw className="size-4" />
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
                  onClick={() => handleBatchCopy('view', false)}
                  disabled={busyBatch}
                >
                  <ExternalLink className="size-3.5" />
                  复制 view ({selectedIds.size})
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => setBatchDeleteOpen(true)}
                  disabled={busyBatch}
                >
                  <Trash2 className="size-3.5" />
                  批量删除 ({selectedIds.size})
                </Button>
              </>
            ) : null}
          </div>

          {accounts.length > 0 ? (
            <div className="overflow-x-auto pb-1">
              <JellyRadio
                compact
                ariaLabel="按主号筛选"
                value={selectedAccountId}
                onChange={(val: string | number) => {
                  setSelectedAccountId(String(val));
                  setPage(0);
                }}
                items={filterItems}
              />
            </div>
          ) : null}
        </div>
      </Card>

      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10 pl-4">
                <Checkbox
                  checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                  onCheckedChange={(v) => toggleAll(v === true)}
                  aria-label="全选当前页"
                />
              </TableHead>
              <TableHead>邮箱地址</TableHead>
              <TableHead className="hidden md:table-cell">主号</TableHead>
              <TableHead className="hidden sm:table-cell">最近收信</TableHead>
              <TableHead className="hidden lg:table-cell">状态</TableHead>
              <TableHead className="pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && items.length === 0 ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={6} className="py-3.5">
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : items.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={6}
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
                const ok = item.last_sync_status === 'ok';
                const acctLabel = formatAccountDisplay(
                  accountMap.get(item.account_id),
                  item.account_email
                );
                return (
                  <TableRow key={item.id} data-state={checked ? 'selected' : undefined}>
                    <TableCell className="pl-4">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => toggleOne(item.id, v === true)}
                        aria-label={`选择 ${item.address}`}
                      />
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col">
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="h-auto justify-start p-0 text-[13px] font-semibold"
                          onClick={() => copyWithFeedback(item.address, '邮箱地址已复制')}
                        >
                          {item.address}
                        </Button>
                        {item.label ? (
                          <span className="text-[11px]" style={{ color: 'var(--ds-text-muted)' }}>
                            {item.label}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      <span
                        className="inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: 'var(--ds-accent-blue-soft)',
                          color: 'var(--ds-accent-blue)',
                        }}
                      >
                        {acctLabel}
                      </span>
                    </TableCell>
                    <TableCell
                      className="hidden text-xs tabular-nums sm:table-cell"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {formatShortTime(item.latest_received_at)}
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      <span className="inline-flex items-center gap-1.5 text-xs">
                        <span
                          className="size-1.5 rounded-full"
                          style={{
                            backgroundColor: !item.enabled
                              ? 'var(--ds-icon-muted)'
                              : ok
                                ? 'var(--ds-accent-green)'
                                : 'var(--ds-status-warning)',
                          }}
                        />
                        {!item.enabled ? '停用' : ok ? '正常' : '异常'}
                      </span>
                    </TableCell>
                    <TableCell className="pr-4">
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          onClick={() => openInbox(item.address, false)}
                        >
                          <MailOpen className="size-3.5" />
                          看信
                          {unread > 0 ? (
                            <span
                              className="inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold text-white tabular-nums"
                              style={{ backgroundColor: 'var(--ds-status-danger)' }}
                            >
                              {unread > 99 ? '99+' : unread}
                            </span>
                          ) : null}
                        </Button>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => handleCopyOtp(item)}
                        >
                          取码
                        </Button>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => handleCopyView(item)}
                        >
                          view
                        </Button>

                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-xs"
                              onClick={() => setVaultTarget(item)}
                              aria-label="收藏为自用"
                              style={{
                                backgroundColor: 'var(--ds-accent-gold-soft)',
                                borderColor: 'var(--ds-status-warning-border)',
                                color: 'var(--ds-accent-gold)',
                              }}
                            >
                              <Star className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>移入自用收藏</TooltipContent>
                        </Tooltip>

                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button type="button" variant="ghost" size="icon-xs" aria-label="更多操作">
                              <MoreHorizontal className="size-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-40">
                            <DropdownMenuItem onClick={() => setLabelTarget(item)}>
                              编辑备注标签
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => handleToggleEnabled(item)}>
                              {item.enabled ? '停用邮箱' : '启用邮箱'}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem onClick={() => handleRotate(item, 'key')}>
                              <KeyRound className="size-3.5" />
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
                              <Trash2 className="size-3.5" />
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
        onSuccess={() => loadData(true)}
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
