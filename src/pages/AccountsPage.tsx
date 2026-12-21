import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Cloud, Globe, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card, CardFooter } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SectionCardHeading } from '@/design-system/patterns';
import { AccountModal } from '../components/AccountModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DomainOnboardModal } from '../components/DomainOnboardModal';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime, isCustomAccount } from '../lib/format';
import type { Account } from '../lib/types';

export function AccountsPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [mailHost, setMailHost] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncingId, setSyncingId] = useState<number | null>(null);

  const [onboardOpen, setOnboardOpen] = useState(false);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null);

  const loadAccounts = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [list, domRes] = await Promise.all([
        api.listAccounts(),
        api.listDomains().catch(() => null),
      ]);
      setAccounts(list);
      if (domRes?.mail_host) setMailHost(domRes.mail_host);
    } catch (err) {
      if (!silent) toast.error(err instanceof Error ? err.message : '加载主号失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAccounts(false);
  }, [loadAccounts]);

  const handleSync = async (acct: Account) => {
    setSyncingId(acct.id);
    try {
      await api.syncAccount(acct.id);
      toast.success(`已触发 ${formatAccountDisplay(acct)} 同步`);
      setTimeout(() => loadAccounts(true), 600);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步失败');
    } finally {
      setSyncingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.deleteAccount(deleteTarget.id);
      toast.success('主号已删除');
      setDeleteTarget(null);
      loadAccounts(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <Card className="p-4 sm:p-5">
        <SectionCardHeading
          title="主号管理"
          subtitle="统一管理自定义域名中转箱与 iCloud 主号"
          badge={`${accounts.length} 个`}
          menuLabel="更多接入"
          actions={[
            {
              id: 'add-manual',
              label: '添加 iCloud / 手动主号',
              onSelect: () => {
                setEditingAccount(null);
                setAccountModalOpen(true);
              },
            },
            {
              id: 'refresh',
              label: '刷新列表',
              onSelect: () => loadAccounts(false),
              separatorBefore: true,
            },
          ]}
          rightSlot={
            <Button type="button" size="sm" onClick={() => setOnboardOpen(true)}>
              <Globe className="size-3.5" />
              接入域名
            </Button>
          }
        />
      </Card>

      {loading && accounts.length === 0 ? (
        <div className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="p-5">
              <Skeleton className="h-5 w-1/3" />
              <Skeleton className="mt-3 h-4 w-2/3" />
            </Card>
          ))}
        </div>
      ) : accounts.length === 0 ? (
        <Card className="py-16 text-center text-sm" style={{ color: 'var(--ds-text-muted)' }}>
          暂无主号，点击右上角接入自定义域名或添加 iCloud 主号
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {accounts.map((acct) => {
            const custom = isCustomAccount(acct);
            const ok = acct.last_sync_status === 'ok';
            return (
              <Card
                key={acct.id}
                className="flex flex-col justify-between gap-4 p-4 transition-[border-color,box-shadow] duration-150 hover:border-[var(--ds-border-hover)] hover:shadow-[var(--ds-shadow-card-hover)] sm:p-5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <span
                      className="grid size-9 shrink-0 place-items-center rounded-[var(--ds-radius-control)]"
                      style={{
                        backgroundColor: custom
                          ? 'var(--ds-accent-teal-soft)'
                          : 'var(--ds-accent-blue-soft)',
                        color: custom ? 'var(--ds-accent-teal)' : 'var(--ds-accent-blue)',
                      }}
                    >
                      {custom ? (
                        <Globe className="size-[18px]" strokeWidth={1.7} />
                      ) : (
                        <Cloud className="size-[18px]" strokeWidth={1.7} />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <Button
                          variant="link"
                          className="h-auto min-w-0 shrink truncate p-0 text-[length:var(--ds-font-growth)] font-semibold"
                          asChild
                        >
                          <Link to={`/accounts/${acct.id}`}>{formatAccountDisplay(acct)}</Link>
                        </Button>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span
                              role="img"
                              aria-label={!acct.enabled ? '已停用' : ok ? '同步正常' : '同步异常'}
                              className="size-2 shrink-0 rounded-[var(--ds-radius-pill)]"
                              style={{
                                backgroundColor: !acct.enabled
                                  ? 'var(--ds-icon-muted)'
                                  : ok
                                    ? 'var(--ds-accent-green)'
                                    : 'var(--ds-status-danger)',
                              }}
                            />
                          </TooltipTrigger>
                          <TooltipContent>
                            {!acct.enabled ? '已停用' : ok ? '同步正常' : '同步异常'}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                      <p className="mt-0.5 truncate text-xs tabular-nums" style={{ color: 'var(--ds-text-muted)' }}>
                        {custom ? '自建域名' : 'iCloud'} · 外部 {acct.alias_count} 个 ·{' '}
                        {formatShortTime(acct.last_synced_at)}
                      </p>
                    </div>
                  </div>
                </div>

                {acct.last_sync_error ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <p
                        className="line-clamp-1 cursor-help rounded-[var(--ds-radius-control)] border px-2.5 py-1.5 text-[length:var(--ds-font-xs)]"
                        style={{
                          backgroundColor: 'var(--ds-status-danger-soft)',
                          borderColor: 'var(--ds-status-danger-border)',
                          color: 'var(--ds-status-danger-text)',
                        }}
                      >
                        {acct.last_sync_error}
                      </p>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-[320px] break-all">
                      {acct.last_sync_error}
                    </TooltipContent>
                  </Tooltip>
                ) : null}

                <CardFooter className="flex items-center justify-between gap-2 border-t px-0 pt-3 pb-0">
                  <Button variant="secondary" size="xs" asChild>
                    <Link to={`/accounts/${acct.id}`}>进入管理</Link>
                  </Button>

                  <div className="flex items-center gap-1">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-xs"
                          onClick={() => handleSync(acct)}
                          disabled={syncingId === acct.id}
                          aria-label="立即同步"
                        >
                          <RefreshCw
                            className={`size-3.5 ${syncingId === acct.id ? 'animate-spin' : ''}`}
                          />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>立即同步</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-xs"
                          onClick={() => {
                            setEditingAccount(acct);
                            setAccountModalOpen(true);
                          }}
                          aria-label="编辑主号"
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>编辑主号</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-xs"
                          onClick={() => setDeleteTarget(acct)}
                          aria-label="删除主号"
                          style={{
                            color: 'var(--ds-status-danger-text)',
                          }}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>删除主号</TooltipContent>
                    </Tooltip>
                  </div>
                </CardFooter>
              </Card>
            );
          })}
        </div>
      )}

      <DomainOnboardModal
        open={onboardOpen}
        mailHost={mailHost}
        onOpenChange={setOnboardOpen}
        onSuccess={() => loadAccounts(true)}
      />

      <AccountModal
        open={accountModalOpen}
        editing={editingAccount}
        defaultMailHost={mailHost}
        onOpenChange={setAccountModalOpen}
        onSuccess={() => loadAccounts(true)}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title="删除主号"
        description={`确定删除主号 ${deleteTarget ? formatAccountDisplay(deleteTarget) : ''} 及其全部外部数据吗？\n若该主号下有「自用收藏」邮箱，系统会自动拦截。`}
        confirmLabel="删除主号"
        destructive
        onConfirm={handleDelete}
      />
    </BlurFade>
  );
}
