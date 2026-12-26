import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowUpRight,
  Cloud,
  Globe,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AccountModal } from '../components/AccountModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DomainOnboardModal } from '../components/DomainOnboardModal';
import { MaddyRelayModal } from '../components/MaddyRelayModal';
import { StatusDot, SyncStatusBadge } from '../components/MailBadges';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime, isCustomAccount } from '../lib/format';
import type { Account, DomainEntry } from '../lib/types';
import './console-layout.css';
import './accounts-r51.css';

export function AccountsPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [mailHost, setMailHost] = useState('');
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [domainsError, setDomainsError] = useState<string | null>(null);
  const [accountsSuccessAt, setAccountsSuccessAt] = useState<number | null>(null);
  const [domainsSuccessAt, setDomainsSuccessAt] = useState<number | null>(null);
  const syncingRef = useRef(new Set<number>());
  const [syncingIds, setSyncingIds] = useState<ReadonlySet<number>>(() => new Set<number>());
  const [deleting, setDeleting] = useState(false);

  const [onboardOpen, setOnboardOpen] = useState(false);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [maddyTarget, setMaddyTarget] = useState<Account | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null);

  const syncTimerRef = useRef<number | null>(null);
  const loadSequence = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSequence.current++;
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, []);

  const loadAccounts = useCallback(async (silent = false) => {
    if (!mountedRef.current) return;
    const sequence = ++loadSequence.current;
    if (!silent) setLoading(true);
    const toError = (message: string) => (err: unknown) =>
      err instanceof Error ? err : new Error(message);
    const [listRes, domRes] = await Promise.all([
      api.listAccounts().catch(toError('加载主号失败')),
      api.listDomains().catch(toError('加载域名失败')),
    ]);
    if (sequence !== loadSequence.current) return;
    if (listRes instanceof Error) {
      setListError(listRes.message);
      if (!silent) toast.error(listRes.message);
    } else {
      setAccounts(listRes);
      setListError(null);
      setAccountsSuccessAt(Date.now());
    }
    if (domRes instanceof Error) {
      setDomainsError(domRes.message);
      if (!silent) toast.error(domRes.message);
    } else if (!Array.isArray(domRes.domains)) {
      setDomainsError('域名数据异常');
    } else {
      setDomains(domRes.domains);
      setMailHost(domRes.mail_host || '');
      setDomainsError(null);
      setDomainsSuccessAt(Date.now());
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAccounts(false);
  }, [loadAccounts]);

  const handleSync = async (acct: Account) => {
    if (syncingRef.current.has(acct.id)) return;
    syncingRef.current.add(acct.id);
    setSyncingIds(new Set(syncingRef.current));
    try {
      await api.syncAccount(acct.id);
      if (!mountedRef.current) return;
      toast.success(`已触发 ${formatAccountDisplay(acct)} 同步`);
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        void loadAccounts(true);
      }, 600);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步失败');
    } finally {
      syncingRef.current.delete(acct.id);
      if (mountedRef.current) setSyncingIds(new Set(syncingRef.current));
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await api.deleteAccount(deleteTarget.id);
      toast.success('主号已删除');
      setDeleteTarget(null);
      void loadAccounts(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeleting(false);
    }
  };

  const domainMaps = useMemo(() => {
    const byAccountId = new Map<number, DomainEntry>();
    const byName = new Map<string, DomainEntry>();
    for (const d of domains) {
      if (d.domain) byName.set(d.domain.trim().toLowerCase(), d);
      if (Array.isArray(d.accounts)) {
        for (const acc of d.accounts) {
          byAccountId.set(acc.account_id, d);
        }
      }
    }
    return { byAccountId, byName };
  }, [domains]);

  const summary = useMemo(() => {
    let customCount = 0;
    let icloudCount = 0;
    let okCount = 0;
    let errorCount = 0;
    let pendingCount = 0;
    let disabledCount = 0;
    let enabledCount = 0;
    let totalAliases = 0;
    let aliasesUnknown = false;

    for (const acct of accounts) {
      if (isCustomAccount(acct)) customCount += 1;
      else icloudCount += 1;
      if (!acct.enabled) {
        disabledCount += 1;
      } else {
        enabledCount += 1;
        if (acct.last_sync_status === 'ok') okCount += 1;
        else if (acct.last_sync_status === 'error') errorCount += 1;
        else pendingCount += 1;
      }
      if (
        typeof acct.alias_count === 'number' &&
        Number.isFinite(acct.alias_count) &&
        acct.alias_count >= 0
      ) {
        totalAliases += acct.alias_count;
      } else {
        aliasesUnknown = true;
      }
    }

    return {
      total: accounts.length,
      customCount,
      icloudCount,
      okCount,
      errorCount,
      pendingCount,
      disabledCount,
      enabledCount,
      totalAliases: aliasesUnknown ? null : totalAliases,
    };
  }, [accounts]);

  const healthStatus = useMemo<{ tone: 'ok' | 'warn' | 'err' | 'muted'; label: string }>(() => {
    if (summary.total === 0) return { tone: 'muted', label: '暂无主号' };
    if (summary.errorCount > 0) {
      return { tone: 'err', label: `${summary.errorCount} 个主号同步异常` };
    }
    if (summary.pendingCount > 0) {
      return { tone: 'warn', label: `${summary.pendingCount} 个主号待同步` };
    }
    if (summary.enabledCount === 0) {
      return { tone: 'muted', label: `${summary.disabledCount} 个主号已停用` };
    }
    if (summary.disabledCount > 0) {
      return {
        tone: 'muted',
        label: `${summary.okCount} 正常 · ${summary.disabledCount} 已停用`,
      };
    }
    return { tone: 'ok', label: '全部正常' };
  }, [summary]);

  const normalizedMailHost = mailHost.trim().toLowerCase();
  const formatStamp = (ts: number | null) =>
    ts ? formatShortTime(new Date(ts).toISOString()) : null;
  const failedMessages: string[] = [];
  if (listError && accounts.length > 0) {
    const stamp = formatStamp(accountsSuccessAt);
    failedMessages.push(`主号列表更新失败${stamp ? `，上次成功于 ${stamp}` : ''}`);
  }
  if (domainsError) {
    const stamp = formatStamp(domainsSuccessAt);
    failedMessages.push(
      `域名状态获取失败，通道绑定待确认${stamp ? `，上次成功于 ${stamp}` : ''}`
    );
  }

  return (
    <BlurFade duration={0.16} offset={2} blur="0px" className="console-accounts-scope space-y-4">
      <PageTopbar
        title="主号管理"
        badge={listError && accounts.length === 0 ? null : (
          <span className="console-topbar-count max-sm:hidden">{accounts.length} 个主号</span>
        )}
        actions={
          <>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="hidden h-[30px] rounded-[7px] px-2.5 text-[12px] sm:inline-flex"
              onClick={() => void loadAccounts(false)}
              aria-label="刷新主号列表"
            >
              <RefreshCw
                className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
                strokeWidth={1.7}
              />
              <span className="hidden sm:inline">刷新</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="hidden h-[30px] rounded-[7px] px-2.5 text-[12px] sm:inline-flex"
              onClick={() => {
                setEditingAccount(null);
                setAccountModalOpen(true);
              }}
              aria-label="添加主号"
            >
              <Plus className="size-3.5" strokeWidth={1.75} />
              <span className="hidden md:inline">添加主号</span>
            </Button>
            <Button
              type="button"
              size="xs"
              className="h-[30px] rounded-[7px] px-2.5 text-[12px] max-sm:w-[30px] max-sm:px-0"
              onClick={() => setOnboardOpen(true)}
              aria-label="一键接入域名"
            >
              <Globe className="size-3.5" strokeWidth={1.7} />
              <span className="hidden sm:inline">一键接入域名</span>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  className="size-[30px] rounded-[7px] sm:hidden"
                  aria-label="更多主号操作"
                >
                  <MoreHorizontal className="size-4" strokeWidth={1.7} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onClick={() => void loadAccounts(false)} disabled={loading}>
                  <RefreshCw
                    className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
                    strokeWidth={1.7}
                  />
                  刷新主号列表
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setEditingAccount(null);
                    setAccountModalOpen(true);
                  }}
                >
                  <Plus className="size-3.5" strokeWidth={1.75} />
                  添加主号
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />

      {failedMessages.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-[12px]"
          style={{
            backgroundColor: 'var(--op-recessed)',
            borderColor: domainsError
              ? 'color-mix(in srgb, var(--op-status-warn) 34%, var(--op-border))'
              : 'var(--op-border)',
            color: 'var(--op-text-2)',
          }}
        >
          <span>{failedMessages.join('；')}</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-7 rounded-[7px] px-2.5 text-[12px]"
            onClick={() => void loadAccounts(false)}
            disabled={loading}
          >
            重试
          </Button>
        </div>
      )}

      {/* Compact Recessed Summary Strip */}
      {accounts.length > 0 && (
      <section aria-label="主号概览统计" className="op-card-recessed console-accounts-summary">
        <div className="console-accounts-summary-cell">
          <span className="text-[11px] font-medium" style={{ color: 'var(--op-text-3)' }}>
            总主号数
          </span>
          <div className="flex items-baseline gap-2">
            <span
              className="console-mono text-[20px] leading-tight font-semibold"
              style={{ color: 'var(--op-text-1)' }}
            >
              {summary.total}
            </span>
            <span className="text-[11px] tabular-nums" style={{ color: 'var(--op-text-3)' }}>
              已启用 {summary.enabledCount} · 地址总数 {summary.totalAliases ?? '—'}
            </span>
          </div>
        </div>

        <div className="console-accounts-summary-cell">
          <span className="text-[11px] font-medium" style={{ color: 'var(--op-text-3)' }}>
            自建域名主号
          </span>
          <div className="flex items-baseline gap-2">
            <span
              className="console-mono text-[20px] leading-tight font-semibold"
              style={{ color: 'var(--op-text-1)' }}
            >
              {summary.customCount}
            </span>
            <span className="text-[11px]" style={{ color: 'var(--op-text-3)' }}>
              Maddy 中转箱
            </span>
          </div>
        </div>

        <div className="console-accounts-summary-cell">
          <span className="text-[11px] font-medium" style={{ color: 'var(--op-text-3)' }}>
            iCloud 主号
          </span>
          <div className="flex items-baseline gap-2">
            <span
              className="console-mono text-[20px] leading-tight font-semibold"
              style={{ color: 'var(--op-text-1)' }}
            >
              {summary.icloudCount}
            </span>
            <span className="text-[11px]" style={{ color: 'var(--op-text-3)' }}>
              隐藏邮件地址
            </span>
          </div>
        </div>

        <div className="console-accounts-summary-cell">
          <span className="text-[11px] font-medium" style={{ color: 'var(--op-text-3)' }}>
            同步异常数
          </span>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className="console-mono text-[20px] leading-tight font-semibold"
              style={{
                color:
                  summary.errorCount > 0 ? 'var(--op-status-err-text)' : 'var(--op-text-1)',
              }}
            >
              {summary.errorCount}
            </span>
            <StatusDot
              tone={healthStatus.tone}
              label={healthStatus.label}
              className="text-[11px]"
            />
          </div>
        </div>
      </section>
      )}

      {/* Account Command Cards */}
      {loading && accounts.length === 0 ? (
        <div className="console-accounts-grid">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="op-card console-account-card">
              <div className="flex items-center gap-3">
                <Skeleton className="size-9 shrink-0 rounded-[9px]" />
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-4 w-3/5" />
                  <Skeleton className="h-3 w-2/5" />
                </div>
              </div>
              <Skeleton className="h-14 w-full rounded-[9px]" />
              <Skeleton className="h-7 w-full" />
            </div>
          ))}
        </div>
      ) : listError && accounts.length === 0 ? (
        <div className="op-card flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
          <span className="console-account-icon size-10">
            <Globe className="size-4" strokeWidth={1.7} />
          </span>
          <div className="space-y-1">
            <p className="text-[13.5px] font-medium" style={{ color: 'var(--op-text-1)' }}>
              主号列表加载失败
            </p>
            <p className="text-[12px]" style={{ color: 'var(--op-text-3)' }}>
              {listError}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-7 rounded-[7px] px-2.5 text-[12px]"
            onClick={() => void loadAccounts(false)}
            disabled={loading}
          >
            重试
          </Button>
        </div>
      ) : accounts.length === 0 ? (
        <div className="op-card flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
          <span className="console-account-icon size-10">
            <Globe className="size-4" strokeWidth={1.7} />
          </span>
          <div className="space-y-1">
            <p className="text-[13.5px] font-medium" style={{ color: 'var(--op-text-1)' }}>
              暂未配置主号
            </p>
            <p className="text-[12px]" style={{ color: 'var(--op-text-3)' }}>
              点击「一键接入域名」或「添加主号」开始统一管理收件通道
            </p>
          </div>
        </div>
      ) : (
        <div className="console-accounts-grid">
          {accounts.map((acct) => {
            const custom = isCustomAccount(acct);
            const displayName = formatAccountDisplay(acct);
            const hasError = acct.enabled && acct.last_sync_status === 'error';
            const isPending = acct.enabled && acct.last_sync_status !== 'ok' && !hasError;

            const domainKey = (acct.email_suffix || acct.email?.replace(/^custom@/, '') || '')
              .trim()
              .replace(/^@/, '')
              .toLowerCase();
            const domainEntry =
              domainMaps.byAccountId.get(acct.id) ||
              (domainKey ? domainMaps.byName.get(domainKey) : undefined);

            const maddyBound = Boolean(
              !custom &&
                acct.imap_host &&
                normalizedMailHost &&
                acct.imap_host.trim().toLowerCase() === normalizedMailHost
            );

            const connected = domainEntry?.idle?.connected;
            const channelState: { tone: 'ok' | 'warn' | 'err' | 'muted'; label: string } = custom
              ? domainsError
                ? { tone: 'warn', label: '待确认' }
                : connected === true
                  ? { tone: 'ok', label: 'IDLE 在线' }
                  : connected === false
                    ? { tone: 'err', label: 'IDLE 未连' }
                    : domainEntry?.in_maddy
                      ? { tone: 'warn', label: 'IDLE 待确认' }
                      : domainEntry
                        ? { tone: 'muted', label: 'IMAP 中转' }
                        : { tone: 'warn', label: '待确认' }
              : domainsError
                ? { tone: 'warn', label: '绑定待确认' }
                : maddyBound
                  ? { tone: 'ok', label: 'Maddy 转发' }
                  : !acct.imap_host?.trim() || !normalizedMailHost
                    ? { tone: 'warn', label: '待确认' }
                    : { tone: 'muted', label: 'iCloud 直连' };

            const aliasCount =
              typeof acct.alias_count === 'number' &&
              Number.isFinite(acct.alias_count) &&
              acct.alias_count >= 0
                ? acct.alias_count
                : null;
            const sharePercent =
              aliasCount === null || summary.totalAliases === null
                ? null
                : summary.totalAliases > 0
                  ? Math.round((aliasCount / summary.totalAliases) * 100)
                  : 0;

            const secondaryIdentity = (() => {
              const parts: string[] = [];
              if (!custom && acct.email && acct.email !== displayName) {
                parts.push(acct.email);
              }
              if (acct.imap_host) {
                parts.push(acct.imap_host);
              }
              return parts.join(' · ') || `#${acct.id}`;
            })();

            const cardStateClass = hasError
              ? 'is-error'
              : !acct.enabled
                ? 'is-disabled'
                : isPending
                  ? 'is-warn'
                  : '';

            return (
              <article
                key={acct.id}
                className={`op-card console-account-card ${cardStateClass}`.trim()}
              >
                <div className="space-y-3.5">
                  {/* Card Header: Neutral Icon + Identity + Micro Tag + 6px Status Dot */}
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="console-account-icon">
                      {custom ? (
                        <Globe className="size-4" strokeWidth={1.7} />
                      ) : (
                        <Cloud className="size-4" strokeWidth={1.7} />
                      )}
                    </span>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex min-w-0 items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Link
                            to={`/accounts/${acct.id}`}
                            title={displayName}
                            className="min-w-0 break-all text-[14px] leading-snug font-semibold tracking-[-0.01em] text-[var(--op-text-1)] hover:underline"
                          >
                            {displayName}
                          </Link>
                          <span
                            className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] border px-1.5 text-[10.5px] leading-none font-medium"
                            style={{
                              backgroundColor: 'var(--op-recessed)',
                              borderColor: 'var(--op-border-subtle)',
                              color: 'var(--op-text-2)',
                            }}
                          >
                            {custom ? '自建域名' : 'iCloud'}
                          </span>
                        </div>

                        <div className="shrink-0 pt-0.5">
                          <SyncStatusBadge
                            enabled={acct.enabled}
                            status={acct.last_sync_status}
                            error={acct.last_sync_error}
                          />
                        </div>
                      </div>

                      <p
                        className="console-mono truncate text-[11.5px]"
                        style={{ color: 'var(--op-text-3)' }}
                        title={secondaryIdentity}
                      >
                        {secondaryIdentity}
                      </p>
                    </div>
                  </div>

                  {/* 3-Column Compact Key Metrics Strip */}
                  <div className="console-account-metrics">
                    <div className="min-w-0">
                      <span
                        className="block text-[11px] leading-tight"
                        style={{ color: 'var(--op-text-3)' }}
                      >
                        地址总数
                      </span>
                      <div className="mt-1 flex items-baseline gap-1">
                        <span
                          className="console-mono text-[14px] leading-none font-semibold"
                          style={{ color: 'var(--op-text-1)' }}
                        >
                          {aliasCount ?? '—'}
                        </span>
                        {aliasCount !== null && (
                          <span className="text-[11px]" style={{ color: 'var(--op-text-3)' }}>
                            个
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="min-w-0">
                      <span
                        className="block text-[11px] leading-tight"
                        style={{ color: 'var(--op-text-3)' }}
                      >
                        最近同步
                      </span>
                      <span
                        className="console-mono mt-1 block truncate text-[12px] leading-snug font-medium"
                        style={{ color: 'var(--op-text-1)' }}
                        title={acct.last_synced_at || undefined}
                      >
                        {formatShortTime(acct.last_synced_at)}
                      </span>
                    </div>

                    <div className="min-w-0">
                      <span
                        className="block text-[11px] leading-tight"
                        style={{ color: 'var(--op-text-3)' }}
                      >
                        通道状态
                      </span>
                      <div className="mt-1">
                        <StatusDot
                          tone={channelState.tone}
                          label={channelState.label}
                          className="text-[11.5px]"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Proportional Share Bar */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] tabular-nums">
                      <span style={{ color: 'var(--op-text-3)' }}>占全部地址</span>
                      <span className="console-mono" style={{ color: 'var(--op-text-2)' }}>
                        {sharePercent === null ? '—' : `${sharePercent}%`}
                      </span>
                    </div>
                    <div className="console-account-share-track" aria-hidden="true">
                      <div
                        className="console-account-share-fill"
                        style={{ width: `${sharePercent ?? 0}%`, opacity: sharePercent === null ? 0 : 1 }}
                      />
                    </div>
                  </div>

                  {/* Restrained Error Notice */}
                  {acct.last_sync_error ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div
                          className="cursor-help rounded-[8px] border px-2.5 py-1.5"
                          style={{
                            backgroundColor:
                              'color-mix(in srgb, var(--op-status-err) 6%, var(--op-sheet))',
                            borderColor:
                              'color-mix(in srgb, var(--op-status-err) 26%, var(--op-border))',
                            color: 'var(--ds-status-danger-text)',
                          }}
                        >
                          <p className="line-clamp-2 break-all text-[11.5px] leading-relaxed">
                            {acct.last_sync_error}
                          </p>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[340px] break-all">
                        {acct.last_sync_error}
                      </TooltipContent>
                    </Tooltip>
                  ) : null}
                </div>

                {/* Refined Footer Action Bar */}
                <footer
                  className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
                  style={{ borderColor: 'var(--op-border-subtle)' }}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant="secondary"
                      size="xs"
                      className="h-7 rounded-[7px] px-2.5 text-[12px]"
                      asChild
                    >
                      <Link to={`/accounts/${acct.id}`}>
                        进入详情
                        <ArrowUpRight className="size-3" strokeWidth={1.8} />
                      </Link>
                    </Button>

                    {!custom ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        className="h-7 rounded-[7px] px-2.5 text-[12px]"
                        onClick={() => setMaddyTarget(acct)}
                      >
                        <Server className="size-3" strokeWidth={1.7} />
                        Maddy 转发
                      </Button>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="size-7 rounded-[7px] text-[var(--op-text-2)] hover:text-[var(--op-text-1)]"
                          onClick={() => void handleSync(acct)}
                          disabled={syncingIds.has(acct.id)}
                          aria-label="立即同步"
                        >
                          <RefreshCw
                            className={`size-3.5 ${syncingIds.has(acct.id) ? 'animate-spin' : ''}`}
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
                          variant="ghost"
                          size="icon-xs"
                          className="size-7 rounded-[7px] text-[var(--op-text-2)] hover:text-[var(--op-text-1)]"
                          onClick={() => {
                            setEditingAccount(acct);
                            setAccountModalOpen(true);
                          }}
                          aria-label="编辑主号"
                        >
                          <Pencil className="size-3.5" strokeWidth={1.7} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>编辑主号</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="size-7 rounded-[7px]"
                          onClick={() => setDeleteTarget(acct)}
                          aria-label="删除主号"
                          style={{ color: 'var(--ds-status-danger-text)' }}
                        >
                          <Trash2 className="size-3.5" strokeWidth={1.7} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>删除主号</TooltipContent>
                    </Tooltip>
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}

      <DomainOnboardModal
        open={onboardOpen}
        mailHost={mailHost}
        onOpenChange={setOnboardOpen}
        onSuccess={() => void loadAccounts(true)}
      />

      <AccountModal
        open={accountModalOpen}
        editing={editingAccount}
        defaultMailHost={mailHost}
        onOpenChange={setAccountModalOpen}
        onSuccess={() => void loadAccounts(true)}
      />

      <MaddyRelayModal
        open={Boolean(maddyTarget)}
        accountId={maddyTarget?.id ?? 0}
        accountEmail={maddyTarget ? maddyTarget.email || formatAccountDisplay(maddyTarget) : ''}
        onOpenChange={(open) => !open && setMaddyTarget(null)}
        onBound={() => void loadAccounts(true)}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => !o && !deleting && setDeleteTarget(null)}
        title="删除主号"
        description={`确定删除主号 ${deleteTarget ? formatAccountDisplay(deleteTarget) : ''} 及其全部外部数据吗？\n若该主号下有「自用收藏」邮箱，系统会自动拦截。`}
        confirmLabel={deleting ? '删除中…' : '删除主号'}
        loading={deleting}
        destructive
        onConfirm={handleDelete}
      />
    </BlurFade>
  );
}
