import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  KeyRound,
  MailOpen,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Star,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
import { SectionCardHeading } from '@/design-system/patterns';
import { AccountModal } from '../components/AccountModal';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { NoteModal } from '../components/NoteModal';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime, isCustomAccount } from '../lib/format';
import type { Account, AliasItem, AppleSessionInfo } from '../lib/types';

export function AccountDetailPage() {
  const { id } = useParams();
  const accountId = Number(id || 0);
  const navigate = useNavigate();
  const { openInbox, copyWithFeedback, unreadMap, refreshUnread } = useAuth();

  const [account, setAccount] = useState<Account | null>(null);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [appleSession, setAppleSession] = useState<AppleSessionInfo | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  const [editOpen, setEditOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteAccountOpen, setDeleteAccountOpen] = useState(false);
  const [vaultTarget, setVaultTarget] = useState<AliasItem | null>(null);
  const [deleteAliasTarget, setDeleteAliasTarget] = useState<AliasItem | null>(null);

  // Apple 2FA auth dialog
  const [appleOpen, setAppleOpen] = useState(false);
  const [appleStep, setAppleStep] = useState<'password' | 'verify'>('password');
  const [applePassword, setApplePassword] = useState('');
  const [appleCode, setAppleCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [appleBusy, setAppleBusy] = useState(false);

  const loadDetail = useCallback(
    async (silent = false) => {
      if (!accountId) return;
      if (!silent) setLoading(true);
      try {
        const res = await api.getAccountDetail(accountId);
        setAccount(res.account);
        setAliases(res.aliases);
        setAppleSession(res.apple_session || null);
      } catch (err) {
        if (!silent) toast.error(err instanceof Error ? err.message : '加载主号详情失败');
      } finally {
        setLoading(false);
      }
    },
    [accountId]
  );

  useEffect(() => {
    loadDetail(false);
  }, [loadDetail]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return aliases;
    return aliases.filter(
      (a) =>
        a.address.toLowerCase().includes(q) || (a.label || '').toLowerCase().includes(q)
    );
  }, [aliases, query]);

  const custom = isCustomAccount(account);
  const singleAccountList = useMemo(() => (account ? [account] : []), [account]);

  const handleSync = async () => {
    if (!account) return;
    setSyncing(true);
    try {
      await api.syncAccount(account.id);
      toast.success('已触发同步');
      setTimeout(() => loadDetail(true), 600);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleSyncAppleAliases = async () => {
    if (!account) return;
    try {
      const s = await api.syncAppleAliases(account.id);
      toast.success(`已同步苹果隐藏邮箱（新增 ${s.created_count || 0} 个）`);
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步别名失败');
    }
  };

  const handleAppleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account) return;
    setAppleBusy(true);
    try {
      if (appleStep === 'password') {
        const res = await api.startAppleAuth(account.id, applePassword);
        if (res.challenge_id || res.status === 'verification_required' || res.status === '2fa_required') {
          setChallengeId(res.challenge_id || '');
          setAppleStep('verify');
          toast.info('请输入 Apple 双重认证验证码');
        } else {
          toast.success('Apple 会话已连接');
          setAppleOpen(false);
          loadDetail(true);
        }
      } else {
        await api.verifyAppleAuth(account.id, appleCode, challengeId);
        toast.success('Apple 双重认证成功');
        setAppleOpen(false);
        loadDetail(true);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Apple 认证失败');
    } finally {
      setAppleBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (!account) return;
    try {
      await api.deleteAccount(account.id);
      toast.success('主号已删除');
      navigate('/accounts');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleCopyOtp = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      await copyWithFeedback(`${item.address}----${link.short_otp_url}`, '已复制取码短链');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取失败');
    }
  };

  const handleCopyView = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      await copyWithFeedback(link.short_view_url, '已复制 view 链接');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取失败');
    }
  };

  const handleVaultAdd = async (note: string) => {
    if (!vaultTarget) return;
    await api.addToVault(vaultTarget.address, note);
    toast.success('已移入自用收藏');
    setVaultTarget(null);
    refreshUnread();
    loadDetail(true);
  };

  const handleDeleteAlias = async () => {
    if (!deleteAliasTarget) return;
    try {
      await api.deleteAlias(deleteAliasTarget.id);
      toast.success('已删除');
      setDeleteAliasTarget(null);
      refreshUnread();
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  if (loading && !account) {
    return (
      <Card className="space-y-3 p-6">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-24 w-full" />
      </Card>
    );
  }

  if (!account) {
    return (
      <Card className="space-y-3 p-10 text-center">
        <p className="text-sm" style={{ color: 'var(--ds-text-muted)' }}>
          未找到该主号
        </p>
        <Button variant="outline" size="sm" asChild>
          <Link to="/accounts">返回主号列表</Link>
        </Button>
      </Card>
    );
  }

  const headerActions = [
    { id: 'back', label: '返回主号列表', onSelect: () => navigate('/accounts') },
    { id: 'sync', label: syncing ? '同步中…' : '立即同步', onSelect: handleSync },
    ...(!custom
      ? [
          {
            id: 'apple-auth',
            label: 'Apple 登录 / 2FA',
            onSelect: () => {
              setAppleStep('password');
              setApplePassword('');
              setAppleCode('');
              setAppleOpen(true);
            },
            separatorBefore: true,
          },
          { id: 'apple-sync', label: '拉取隐藏邮箱', onSelect: handleSyncAppleAliases },
        ]
      : []),
    { id: 'edit', label: '编辑主号', onSelect: () => setEditOpen(true), separatorBefore: true },
    { id: 'delete', label: '删除主号', onSelect: () => setDeleteAccountOpen(true), separatorBefore: true },
  ];

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <Card className="p-4 sm:p-5">
        <SectionCardHeading
          title={formatAccountDisplay(account)}
          subtitle={`${custom ? '自建域名' : 'iCloud'} · 外部 ${account.alias_count} 个 · 上次同步 ${formatShortTime(account.last_synced_at)}`}
          badge={account.last_sync_status === 'ok' ? '正常' : '异常'}
          menuLabel="主号操作"
          actions={headerActions}
          rightSlot={
            <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" />
              新建
            </Button>
          }
        />

        {account.last_sync_error ? (
          <p
            className="mt-3 rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs"
            style={{
              backgroundColor: 'var(--ds-status-danger-soft)',
              borderColor: 'var(--ds-status-danger-border)',
              color: 'var(--ds-status-danger-text)',
            }}
          >
            {account.last_sync_error}
          </p>
        ) : null}

        {!custom && appleSession?.status ? (
          <p className="mt-2 text-xs" style={{ color: 'var(--ds-text-muted)' }}>
            Apple 会话状态：{appleSession.status}
          </p>
        ) : null}

        <div className="relative mt-4 flex items-center">
          <Search
            className="pointer-events-none absolute left-3 size-4"
            style={{ color: 'var(--ds-icon-muted)' }}
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选当前主号下的隐私邮箱…"
            aria-label="筛选当前主号下的隐私邮箱"
            className="pl-9"
          />
        </div>
      </Card>

      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">邮箱地址</TableHead>
              <TableHead className="hidden sm:table-cell">最近收信</TableHead>
              <TableHead className="pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={3}
                  className="py-14 text-center text-sm"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  当前主号暂无外部隐私邮箱
                </TableCell>
              </TableRow>
            ) : (
              filtered.map((item) => {
                const unread = unreadMap[item.address.toLowerCase()]?.unread || 0;
                return (
                  <TableRow key={item.id}>
                    <TableCell className="pl-4">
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
                    <TableCell
                      className="hidden text-xs tabular-nums sm:table-cell"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {formatShortTime(item.latest_received_at)}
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
                        <Button type="button" variant="outline" size="xs" onClick={() => handleCopyOtp(item)}>
                          取码
                        </Button>
                        <Button type="button" variant="outline" size="xs" onClick={() => handleCopyView(item)}>
                          view
                        </Button>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="outline"
                              size="icon-xs"
                              onClick={() => setVaultTarget(item)}
                              aria-label="移入自用"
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
                            <Button type="button" variant="ghost" size="icon-xs" aria-label="更多">
                              <MoreHorizontal className="size-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-36">
                            <DropdownMenuItem
                              onClick={() =>
                                api
                                  .rotateAliasCredential(item.id, 'key')
                                  .then(() => toast.success('已轮换 API Key'))
                                  .catch((e) => toast.error(e.message))
                              }
                            >
                              <KeyRound className="size-3.5" />
                              轮换 Key
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onClick={() => setDeleteAliasTarget(item)}
                            >
                              <Trash2 className="size-3.5" />
                              删除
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

      <AccountModal
        open={editOpen}
        editing={account}
        onOpenChange={setEditOpen}
        onSuccess={() => loadDetail(true)}
      />

      <AliasCreateModal
        open={createOpen}
        accounts={singleAccountList}
        defaultAccountId={account.id}
        onOpenChange={setCreateOpen}
        onSuccess={() => loadDetail(true)}
      />

      <NoteModal
        open={Boolean(vaultTarget)}
        onOpenChange={(o) => !o && setVaultTarget(null)}
        title="移入自用收藏"
        address={vaultTarget?.address || ''}
        confirmLabel="确认移入"
        onSubmit={handleVaultAdd}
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

      <Dialog open={appleOpen} onOpenChange={setAppleOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>{appleStep === 'password' ? '登录 Apple 账户' : '输入双重认证验证码'}</DialogTitle>
            <DialogDescription>
              {appleStep === 'password'
                ? `为 ${account.email} 建立 Apple 隐藏邮箱管理会话。`
                : '请输入发送到你受信任设备的 6 位验证码。'}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleAppleSubmit} className="space-y-3">
            {appleStep === 'password' ? (
              <div className="space-y-1.5">
                <label
                  htmlFor="apple-id-password"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  Apple ID 密码
                </label>
                <Input
                  id="apple-id-password"
                  type="password"
                  value={applePassword}
                  onChange={(e) => setApplePassword(e.target.value)}
                  placeholder="请输入 Apple ID 密码"
                  autoFocus
                />
              </div>
            ) : (
              <div className="space-y-1.5">
                <label
                  htmlFor="apple-2fa-code"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  双重认证验证码
                </label>
                <Input
                  id="apple-2fa-code"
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
              <Button type="button" variant="outline" onClick={() => setAppleOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={appleBusy}>
                {appleStep === 'password' ? '下一步' : '提交验证'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </BlurFade>
  );
}
