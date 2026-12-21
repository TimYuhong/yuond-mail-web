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
import { SyncStatusBadge } from '../components/MailBadges';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime, isCustomAccount } from '../lib/format';
import type { Account } from '../lib/types';
import './console-layout.css';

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
    <BlurFade duration={0.3} offset={4} blur="3px" className="console-accounts-scope space-y-4">
      <Card className="p-4 sm:p-5">
        <SectionCardHeading
          className="ds-tabular-badge ds-heading-safe"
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
              <Globe className="size-3.5" strokeWidth={1.7} />
              接入域名
            </Button>
          }
        />
      </Card>

      {loading && accounts.length === 0 ? (
        <div className="console-accounts-grid">
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="gap-4 p-4 sm:p-5">
              <div className="flex items-center gap-3.5">
                <Skeleton className="size-10 shrink-0 rounded-[var(--ds-radius-control)]" />
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-4 w-3/5" />
                  <Skeleton className="h-3.5 w-4/5" />
                </div>
              </div>
              <Skeleton className="h-8 w-full" />
            </Card>
          ))}
        </div>
      ) : accounts.length === 0 ? (
        <Card className="py-16 text-center text-sm" style={{ color: 'var(--ds-text-muted)' }}>
          暂无主号，点击右上角接入自定义域名或添加 iCloud 主号
        </Card>
      ) : (
        <div className="console-accounts-grid">
          {accounts.map((acct) => {
            const custom = isCustomAccount(acct);
            const displayName = formatAccountDisplay(acct);
            return (
              <Card
                key={acct.id}
                className="flex min-w-0 flex-col justify-between gap-4 p-4 transition-[border-color,box-shadow] duration-150 hover:border-[var(--ds-border-hover)] hover:shadow-[var(--ds-shadow-card-hover)] sm:p-5"
              >
                <div className="space-y-3">
                  <div className="flex min-w-0 items-start gap-3.5">
                    <span
                      className="grid size-10 shrink-0 place-items-center rounded-[var(--ds-radius-control)]"
                      style={{
                        backgroundColor: custom
                          ? 'var(--ds-accent-teal-soft)'
                          : 'var(--ds-accent-blue-soft)',
                        color: custom ? 'var(--ds-accent-teal)' : 'var(--ds-accent-blue)',
                      }}
                    >
                      {custom ? (
                        <Globe className="size-5" strokeWidth={1.7} />
                      ) : (
                        <Cloud className="size-5" strokeWidth={1.7} />
                      )}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex min-w-0 items-start justify-between gap-2.5">
                        <Button
                          variant="link"
                          className="block h-auto min-w-0 flex-1 justify-start whitespace-normal p-0 text-left text-[length:var(--ds-font-growth)] font-medium leading-snug"
                          style={{ fontFamily: 'var(--ds-font-prose)', overflowWrap: 'anywhere' }}
                          asChild
                        >
                          <Link to={`/accounts/${acct.id}`} title={displayName}>
                            <span className="line-clamp-2 break-all">{displayName}</span>
                          </Link>
                        </Button>
                        <SyncStatusBadge
                          enabled={acct.enabled}
                          status={acct.last_sync_status}
                          error={acct.last_sync_error}
                        />
                      </div>
                      <div
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums leading-relaxed"
                        style={{ color: 'var(--ds-text-muted)' }}
                      >
                        <span className="whitespace-nowrap">{custom ? '自建域名' : 'iCloud'}</span>
                        <span aria-hidden="true">·</span>
                        <span className="whitespace-nowrap">外部 {acct.alias_count} 个</span>
                        <span className="inline-flex items-center gap-x-2 whitespace-nowrap">
                          <span aria-hidden="true">·</span>
                          <span>同步 {formatShortTime(acct.last_synced_at)}</span>
                        </span>
                      </div>
                    </div>
                  </div>

                  {acct.last_sync_error ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div
                          className="cursor-help rounded-[var(--ds-radius-control)] border px-3 py-2"
                          style={{
                            backgroundColor: 'var(--ds-status-danger-soft)',
                            borderColor: 'var(--ds-status-danger-border)',
                            color: 'var(--ds-status-danger-text)',
                          }}
                        >
                          <p className="line-clamp-2 break-all text-xs leading-relaxed">
                            {acct.last_sync_error}
                          </p>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[320px] break-all">
                        {acct.last_sync_error}
                      </TooltipContent>
                    </Tooltip>
                  ) : null}
                </div>

                <CardFooter
                  className="flex items-center justify-between gap-2 border-t px-0 pt-3.5 pb-0 [.border-t]:pt-3.5"
                  style={{ borderColor: 'var(--ds-border-default)' }}
                >
                  <Button variant="secondary" size="sm" asChild>
                    <Link to={`/accounts/${acct.id}`}>进入管理</Link>
                  </Button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-sm"
                          onClick={() => handleSync(acct)}
                          disabled={syncingId === acct.id}
                          aria-label="立即同步"
                        >
                          <RefreshCw
                            className={`size-4 ${syncingId === acct.id ? 'animate-spin' : ''}`}
                            strokeWidth={1.7}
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
                          size="icon-sm"
                          onClick={() => {
                            setEditingAccount(acct);
                            setAccountModalOpen(true);
                          }}
                          aria-label="编辑主号"
                        >
                          <Pencil className="size-4" strokeWidth={1.7} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>编辑主号</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-sm"
                          onClick={() => setDeleteTarget(acct)}
                          aria-label="删除主号"
                          style={{
                            color: 'var(--ds-status-danger-text)',
                          }}
                        >
                          <Trash2 className="size-4" strokeWidth={1.7} />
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
