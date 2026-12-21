import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Copy,
  ExternalLink,
  Globe,
  Layers,
  MailOpen,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  Star,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
import JellyRadio from '@/components/JellyRadio';
import { MetricListRow, SectionCardHeading } from '@/design-system/patterns';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmailAddressCell, UnreadBadge } from '../components/MailBadges';
import { NoteModal } from '../components/NoteModal';
import { useAuth, useMailRefresh } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import type { VaultItem } from '../lib/types';

type GroupMode = 'note' | 'account';
interface ActiveCategory {
  mode: 'all' | 'note' | 'account';
  key: string;
  title: string;
}

const VAULT_CATEGORY_PANEL_ID = 'vault-category-panel';

interface BatchProgress {
  label: string;
  completed: number;
  total: number;
}

export function VaultPage() {
  const { openInbox, copyWithFeedback, inboxTarget } = useAuth();
  const vaultSeq = useRef(0);
  const wasViewingVault = useRef(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const accountParam = searchParams.get('account');
  const prevAccountParamRef = useRef<string | null>(accountParam);
  const [items, setItems] = useState<VaultItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [groupMode, setGroupMode] = useState<GroupMode>('note');
  const [selectedCategory, setSelectedCategory] = useState<ActiveCategory | null>(null);
  const [queryInput, setQueryInput] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());

  const [noteTarget, setNoteTarget] = useState<VaultItem | null>(null);
  const [unvaultTarget, setUnvaultTarget] = useState<VaultItem | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<VaultItem | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [busyBatch, setBusyBatch] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);

  const loadVault = useCallback(async (silent = false) => {
    const seq = ++vaultSeq.current;
    if (!silent) setLoading(true);
    try {
      const res = await api.listVault();
      if (seq !== vaultSeq.current) return;
      setItems(Array.isArray(res.items) ? res.items : []);
    } catch (err) {
      if (!silent && seq === vaultSeq.current) toast.error(err instanceof Error ? err.message : '加载自用收藏失败');
    } finally {
      if (seq === vaultSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadVault(false);
  }, [loadVault]);

  useMailRefresh(loadVault);
  useEffect(() => {
    if (wasViewingVault.current && !inboxTarget) loadVault(true);
    wasViewingVault.current = Boolean(inboxTarget?.isVaulted);
  }, [inboxTarget, loadVault]);

  useEffect(() => {
    const prevAccountParam = prevAccountParamRef.current;
    if (accountParam) {
      const match = items.find((it) => String(it.account_id) === accountParam);
      const title = match
        ? match.account_name || match.account_email || `主号 #${accountParam}`
        : `主号 #${accountParam}`;
      setSelectedCategory((prev) => {
        if (prev?.mode === 'account' && prev.key === accountParam && prev.title === title) return prev;
        return { mode: 'account', key: accountParam, title };
      });
    } else if (prevAccountParam) {
      setSelectedCategory(null);
      setSelectedIds(new Set());
    }
    prevAccountParamRef.current = accountParam;
  }, [accountParam, items]);

  const categories = useMemo(() => {
    if (groupMode === 'note') {
      const map = new Map<string, { key: string; title: string; count: number; empty: boolean }>();
      for (const it of items) {
        const raw = (it.note || '').trim();
        const isEmpty = !raw;
        const key = isEmpty ? '__uncategorized__' : raw.toLowerCase();
        const ex = map.get(key);
        if (ex) ex.count += 1;
        else map.set(key, { key, title: isEmpty ? '未分类' : raw, count: 1, empty: isEmpty });
      }
      return Array.from(map.values()).sort((a, b) => {
        if (a.empty !== b.empty) return a.empty ? 1 : -1;
        if (b.count !== a.count) return b.count - a.count;
        return a.title.localeCompare(b.title);
      });
    }

    const map = new Map<string, { key: string; title: string; count: number; empty: boolean }>();
    for (const it of items) {
      const key = String(it.account_id);
      const title = it.account_name || it.account_email || `主号 #${it.account_id}`;
      const ex = map.get(key);
      if (ex) ex.count += 1;
      else map.set(key, { key, title, count: 1, empty: false });
    }
    return Array.from(map.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.title.localeCompare(b.title);
    });
  }, [items, groupMode]);

  const query = queryInput.trim().toLowerCase();

  const searchResults = useMemo(() => {
    if (!query) return [];
    return items.filter(
      (it) =>
        it.address.toLowerCase().includes(query) ||
        (it.note || '').toLowerCase().includes(query) ||
        (it.account_name || '').toLowerCase().includes(query) ||
        (it.account_email || '').toLowerCase().includes(query) ||
        (it.label || '').toLowerCase().includes(query)
    );
  }, [items, query]);

  const visibleItems = useMemo(() => {
    if (!selectedCategory) return [];
    return items.filter((it) => {
      if (selectedCategory.mode === 'note') {
        const raw = (it.note || '').trim();
        const match =
          selectedCategory.key === '__uncategorized__'
            ? !raw
            : raw.toLowerCase() === selectedCategory.key;
        if (!match) return false;
      } else if (selectedCategory.mode === 'account') {
        if (String(it.account_id) !== selectedCategory.key) return false;
      }
      if (query) {
        return (
          it.address.toLowerCase().includes(query) ||
          (it.note || '').toLowerCase().includes(query) ||
          (it.account_name || '').toLowerCase().includes(query) ||
          (it.account_email || '').toLowerCase().includes(query) ||
          (it.label || '').toLowerCase().includes(query)
        );
      }
      return true;
    });
  }, [items, selectedCategory, query]);

  const displayedItems = selectedCategory ? visibleItems : searchResults;

  useEffect(() => {
    const valid = new Set(displayedItems.map((x) => x.id));
    setSelectedIds((prev) => {
      const next = new Set<number>();
      prev.forEach((id) => {
        if (valid.has(id)) next.add(id);
      });
      if (next.size === prev.size) return prev;
      return next;
    });
  }, [displayedItems]);

  const handleSaveNote = async (note: string) => {
    if (!noteTarget) return;
    await api.updateVaultNote(noteTarget.id, note);
    toast.success('备注已保存');
    setNoteTarget(null);
    loadVault(true);
  };

  const handleUnvault = async () => {
    if (!unvaultTarget) return;
    try {
      await api.removeFromVault(unvaultTarget.id);
      toast.success('已移出自用收藏');
      setUnvaultTarget(null);
      loadVault(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '移出失败');
    }
  };

  const handlePurge = async () => {
    if (!purgeTarget) return;
    try {
      await api.purgeVaultedAlias(purgeTarget.id);
      toast.success('已永久删除自用邮箱');
      setPurgeTarget(null);
      loadVault(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBusyBatch(true);
    setBatchDeleteOpen(false);
    setBatchProgress({ label: '正在批量永久删除', completed: 0, total: ids.length });
    try {
      let deleted = 0;
      let failed = 0;
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const res = await api.batchDeleteVault(chunk);
        deleted += res.deleted_count;
        failed += res.failed.length;
        setBatchProgress({
          label: '正在批量永久删除',
          completed: Math.min(i + chunk.length, ids.length),
          total: ids.length,
        });
      }
      setSelectedIds(new Set());
      if (failed > 0) toast.warning(`已删除 ${deleted} 个，失败 ${failed} 个`);
      else toast.success(`已永久删除 ${deleted} 个自用邮箱`);
      loadVault(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量删除失败');
    } finally {
      setBusyBatch(false);
      setBatchProgress(null);
    }
  };

  const handleBack = () => {
    setSelectedCategory(null);
    setSelectedIds(new Set());
    setQueryInput('');
    if (accountParam) {
      const next = new URLSearchParams(searchParams);
      next.delete('account');
      setSearchParams(next, { replace: true });
    }
  };

  const batchPct =
    batchProgress && batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  const renderTable = (rows: VaultItem[], emptyText: string) => {
    const allSelected = rows.length > 0 && selectedIds.size === rows.length;
    const someSelected = selectedIds.size > 0 && selectedIds.size < rows.length;
    return (
      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10 py-2.5 pl-4">
                <Checkbox
                  checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                  onCheckedChange={(v) =>
                    setSelectedIds(v === true ? new Set(rows.map((x) => x.id)) : new Set())
                  }
                  aria-label="全选"
                />
              </TableHead>
              <TableHead className="py-2.5">隐私邮箱</TableHead>
              <TableHead className="hidden py-2.5 md:table-cell">用途备注</TableHead>
              <TableHead className="hidden py-2.5 whitespace-nowrap sm:table-cell">最近收信</TableHead>
              <TableHead className="py-2.5 pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={5}
                  className="py-14 text-center text-sm"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  {emptyText}
                </TableCell>
              </TableRow>
            ) : (
              rows.map((item) => {
                const checked = selectedIds.has(item.id);
                return (
                  <TableRow key={item.id} data-state={checked ? 'selected' : undefined}>
                    <TableCell className="py-2.5 pl-4">
                      <Checkbox
                        checked={checked}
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
                    <TableCell className="py-2.5">
                      <EmailAddressCell
                        address={item.address}
                        label={item.label}
                        onCopy={(address) => copyWithFeedback(address, '邮箱地址已复制')}
                      />
                    </TableCell>
                    <TableCell className="hidden py-2.5 md:table-cell">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setNoteTarget(item)}
                      >
                        <Pencil className="size-3" strokeWidth={1.7} />
                        {item.note || '添加备注'}
                      </Button>
                    </TableCell>
                    <TableCell
                      className="hidden py-2.5 text-xs tabular-nums whitespace-nowrap sm:table-cell"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {formatShortTime(item.latest_received_at)}
                    </TableCell>
                    <TableCell className="py-2.5 pr-4 whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          onClick={() => openInbox(item.address, true)}
                        >
                          <MailOpen className="size-3.5" strokeWidth={1.7} />
                          看信
                          <UnreadBadge count={item.unread} />
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="hidden sm:inline-flex"
                          onClick={() =>
                            copyWithFeedback(`${item.address}----${item.short_otp_url}`, '已复制取码短链')
                          }
                        >
                          取码
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="hidden sm:inline-flex"
                          onClick={() => copyWithFeedback(item.short_view_url, '已复制 view 链接')}
                        >
                          view
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="hidden sm:inline-flex"
                          onClick={() => setUnvaultTarget(item)}
                        >
                          移出
                        </Button>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-xs"
                              className="hidden sm:inline-flex"
                              onClick={() => setPurgeTarget(item)}
                              aria-label="永久删除"
                              style={{
                                backgroundColor: 'var(--ds-status-danger-soft)',
                                borderColor: 'var(--ds-status-danger-border)',
                                color: 'var(--ds-status-danger-text)',
                              }}
                            >
                              <Trash2 className="size-3.5" strokeWidth={1.7} />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>永久删除</TooltipContent>
                        </Tooltip>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button type="button" variant="ghost" size="icon-xs" aria-label="更多操作">
                              <MoreHorizontal className="size-3.5" strokeWidth={1.7} />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-44">
                            <DropdownMenuItem
                              className="sm:hidden"
                              onClick={() =>
                                copyWithFeedback(
                                  `${item.address}----${item.short_otp_url}`,
                                  '已复制取码短链'
                                )
                              }
                            >
                              <Copy className="size-3.5" strokeWidth={1.7} />
                              复制取码
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              className="sm:hidden"
                              onClick={() =>
                                copyWithFeedback(item.short_view_url, '已复制 view 链接')
                              }
                            >
                              <ExternalLink className="size-3.5" strokeWidth={1.7} />
                              复制 view
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              className="sm:hidden"
                              onClick={() => setUnvaultTarget(item)}
                            >
                              <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                              移出自用收藏
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              className="sm:hidden"
                              variant="destructive"
                              onClick={() => setPurgeTarget(item)}
                            >
                              <Trash2 className="size-3.5" strokeWidth={1.7} />
                              永久删除
                            </DropdownMenuItem>
                            <DropdownMenuSeparator className="sm:hidden" />
                            <DropdownMenuItem onClick={() => setNoteTarget(item)}>
                              <Pencil className="size-3.5" strokeWidth={1.7} />
                              编辑用途备注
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
      </Card>
    );
  };

  if (!selectedCategory) {
    return (
      <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
        <Card className="p-4 sm:p-5">
          <SectionCardHeading
            className="ds-heading-safe"
            title="自用收藏"
            subtitle="按用途备注或主号分类进入二级列表"
            rightSlot={
              <Button type="button" variant="outline" size="sm" onClick={() => loadVault(false)}>
                <RefreshCw className="size-3.5" strokeWidth={1.7} />
                刷新
              </Button>
            }
          />

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex min-w-[240px] flex-1 items-center">
              <Search
                className="pointer-events-none absolute left-3 size-4"
                strokeWidth={1.7}
                style={{ color: 'var(--ds-icon-muted)' }}
              />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜索自用邮箱或用途备注…"
                aria-label="搜索自用邮箱或用途备注"
                className="pl-9 pr-9"
              />
              {queryInput ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="absolute right-1.5"
                  onClick={() => setQueryInput('')}
                  aria-label="清空搜索"
                >
                  <X className="size-3.5" strokeWidth={1.7} />
                </Button>
              ) : null}
            </div>

            <JellyRadio
              compact
              ariaLabel="自用分类方式"
              value={groupMode}
              onChange={(v: string | number) => setGroupMode(v === 'account' ? 'account' : 'note')}
              items={[
                { value: 'note', label: '按用途', ariaControls: VAULT_CATEGORY_PANEL_ID },
                { value: 'account', label: '按主号', ariaControls: VAULT_CATEGORY_PANEL_ID },
              ]}
            />
          </div>

          {query ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs tabular-nums" style={{ color: 'var(--ds-text-muted)' }}>
                找到 {searchResults.length} 个
              </p>
              {selectedIds.size > 0 ? (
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
              ) : null}
            </div>
          ) : null}

          {batchProgress ? (
            <div className="mt-3 space-y-1.5">
              <p className="text-xs tabular-nums" style={{ color: 'var(--ds-text-subtle)' }}>
                {batchProgress.label} {batchProgress.completed} / {batchProgress.total} ({batchPct}%)
              </p>
              <Progress value={batchPct} aria-label={batchProgress.label} />
            </div>
          ) : null}
        </Card>

        <div id={VAULT_CATEGORY_PANEL_ID} className="space-y-4">
          {query ? (
            renderTable(searchResults, '没有匹配的自用邮箱')
          ) : loading && items.length === 0 ? (
            <Card className="space-y-2 p-4 sm:p-5">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </Card>
          ) : items.length === 0 ? (
            <Card
              className="flex flex-col items-center justify-center gap-2 py-16 text-center text-sm"
              style={{ color: 'var(--ds-text-muted)' }}
            >
              <Star className="size-6 opacity-40" strokeWidth={1.7} />
              <p>暂无自用收藏，可在「全部邮箱」点击星标移入隔离库</p>
            </Card>
          ) : (
            <>
              <Card className="p-2">
                <MetricListRow
                  density="comfortable"
                  icon={<Layers className="size-4" strokeWidth={1.7} />}
                  tone="neutral"
                  title="全部自用邮箱"
                  subtitle="浏览全部已隔离的自用邮箱"
                  value={`${items.length} 个`}
                  onClick={() => {
                    setQueryInput('');
                    setSelectedCategory({ mode: 'all', key: 'all', title: '全部自用邮箱' });
                  }}
                />
              </Card>

              <Card className="p-4 sm:p-5">
                <SectionCardHeading
                  className="ds-heading-safe"
                  title={groupMode === 'note' ? '用途分类' : '主号分类'}
                  subtitle="点击进入对应分类管理邮箱"
                />
                <div className="mt-3 space-y-1">
                  {categories.map((cat) => (
                    <MetricListRow
                      key={`${groupMode}-${cat.key}`}
                      density="comfortable"
                      icon={
                        groupMode === 'note' ? (
                          <Tag className="size-4" strokeWidth={1.7} />
                        ) : (
                          <Globe className="size-4" strokeWidth={1.7} />
                        )
                      }
                      tone={groupMode === 'note' ? (cat.empty ? 'neutral' : 'gold') : 'teal'}
                      title={cat.title}
                      value={`${cat.count} 个`}
                      onClick={() => {
                        setQueryInput('');
                        setSelectedCategory({
                          mode: groupMode,
                          key: cat.key,
                          title: cat.title,
                        });
                      }}
                    />
                  ))}
                </div>
              </Card>
            </>
          )}
        </div>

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
    );
  }

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <Card className="p-4 sm:p-5">
        <SectionCardHeading
          className="ds-heading-safe"
          title={selectedCategory.title}
          subtitle="仅当前分类内的自用邮箱"
          rightSlot={
            <Button type="button" variant="outline" size="sm" onClick={handleBack}>
              <ArrowLeft className="size-3.5" strokeWidth={1.7} />
              返回
            </Button>
          }
        />

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div className="relative flex min-w-[200px] flex-1 items-center">
            <Search
              className="pointer-events-none absolute left-3 size-4"
              strokeWidth={1.7}
              style={{ color: 'var(--ds-icon-muted)' }}
            />
            <Input
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="在当前分类中筛选…"
              aria-label="在当前分类中筛选"
              className="pl-9 pr-9"
            />
            {queryInput ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="absolute right-1.5"
                onClick={() => setQueryInput('')}
                aria-label="清空搜索"
              >
                <X className="size-3.5" strokeWidth={1.7} />
              </Button>
            ) : null}
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                onClick={() => loadVault(false)}
                aria-label="刷新"
              >
                <RefreshCw className="size-4" strokeWidth={1.7} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>刷新</TooltipContent>
          </Tooltip>
          {selectedIds.size > 0 ? (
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
          ) : null}
        </div>

        {query ? (
          <p className="mt-2 text-xs tabular-nums" style={{ color: 'var(--ds-text-muted)' }}>
            找到 {visibleItems.length} 个
          </p>
        ) : null}

        {batchProgress ? (
          <div className="mt-3 space-y-1.5">
            <p className="text-xs tabular-nums" style={{ color: 'var(--ds-text-subtle)' }}>
              {batchProgress.label} {batchProgress.completed} / {batchProgress.total} ({batchPct}%)
            </p>
            <Progress value={batchPct} aria-label={batchProgress.label} />
          </div>
        ) : null}
      </Card>

      {loading && items.length === 0 ? (
        <Card className="space-y-2 p-4 sm:p-5">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </Card>
      ) : (
        renderTable(visibleItems, '当前分类暂无匹配邮箱')
      )}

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
  );
}
