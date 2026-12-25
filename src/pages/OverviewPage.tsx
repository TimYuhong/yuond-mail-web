import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowUpRight, Globe, Layers, Plus, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { BorderBeam } from '@/components/ui/border-beam';
import { Button } from '@/components/ui/button';
import { MagicCard } from '@/components/ui/magic-card';
import { Skeleton } from '@/components/ui/skeleton';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import './mail-layout.css';
import { AccountModal } from '../components/AccountModal';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { DomainOnboardModal } from '../components/DomainOnboardModal';
import { StatusDot, type StatusDotTone } from '../components/MailBadges';
import { useAuth } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime, isCustomAccount } from '../lib/format';
import type { Account, DomainEntry } from '../lib/types';

const PULSE_HEIGHTS = [10, 16, 13, 21, 18, 25];

function getAccountStatus(acct: Account): { tone: StatusDotTone; label: string } {
  if (!acct.enabled) return { tone: 'muted', label: '已停用' };
  if (acct.last_sync_status === 'ok') return { tone: 'ok', label: '正常' };
  if (acct.last_sync_status === 'error') return { tone: 'err', label: '异常' };
  return { tone: 'warn', label: '待同步' };
}

export function OverviewPage() {
  const navigate = useNavigate();
  const reducedMotion = usePrefersReducedMotion();
  const { unreadMap, sseConnected } = useAuth();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [mailHost, setMailHost] = useState('');
  const [externalTotal, setExternalTotal] = useState(0);
  const [vaultTotal, setVaultTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  const [onboardOpen, setOnboardOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [aliasOpen, setAliasOpen] = useState(false);

  const loadOverview = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [accts, aliasRes, vaultRes, domRes] = await Promise.all([
        api.listAccounts(),
        api.listAliases({ limit: 1, offset: 0 }),
        api.listVault().catch(() => null),
        api.listDomains().catch(() => null),
      ]);
      setAccounts(accts);
      setExternalTotal(aliasRes.pagination.total || 0);
      if (vaultRes) setVaultTotal(Number(vaultRes.total_vault_count || 0));
      if (domRes) {
        setDomains(Array.isArray(domRes.domains) ? domRes.domains : []);
        setMailHost(domRes.mail_host || '');
      }
    } catch (err) {
      if (!silent) toast.error(err instanceof Error ? err.message : '加载总览失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOverview(false);
  }, [loadOverview]);

  const activeDomains = useMemo(
    () =>
      domains.filter(
        (d) => (Array.isArray(d.accounts) && d.accounts.length > 0) || Boolean(d.idle?.connected)
      ),
    [domains]
  );

  const connectedCount = useMemo(
    () => activeDomains.filter((d) => d.idle?.connected).length,
    [activeDomains]
  );

  const sortedAccounts = useMemo(
    () => [...accounts].sort((a, b) => b.alias_count - a.alias_count),
    [accounts]
  );

  const metrics = useMemo(() => {
    let customAccountCount = 0;
    let icloudAccountCount = 0;
    let customAliasCount = 0;
    let icloudAliasCount = 0;
    let okAccountCount = 0;
    let errorAccountCount = 0;
    let pendingAccountCount = 0;
    let disabledAccountCount = 0;
    let latestSyncRaw: string | null = null;
    let latestSyncMs = 0;

    for (const acct of accounts) {
      if (isCustomAccount(acct)) {
        customAccountCount += 1;
        customAliasCount += acct.alias_count;
      } else {
        icloudAccountCount += 1;
        icloudAliasCount += acct.alias_count;
      }
      if (!acct.enabled) {
        disabledAccountCount += 1;
      } else if (acct.last_sync_status === 'ok') {
        okAccountCount += 1;
      } else if (acct.last_sync_status === 'error') {
        errorAccountCount += 1;
      } else {
        pendingAccountCount += 1;
      }
      if (acct.last_synced_at) {
        const dt = new Date(
          acct.last_synced_at.includes('T')
            ? acct.last_synced_at
            : acct.last_synced_at.replace(' ', 'T')
        );
        const ms = dt.getTime();
        if (!Number.isNaN(ms) && ms > latestSyncMs) {
          latestSyncMs = ms;
          latestSyncRaw = acct.last_synced_at;
        }
      }
    }

    const activeAccountCount = accounts.length - disabledAccountCount;
    const compositionTotal = customAliasCount + icloudAliasCount + vaultTotal;
    const peakAccountCount = Math.max(1, ...accounts.map((a) => a.alias_count));

    return {
      customAccountCount,
      icloudAccountCount,
      customAliasCount,
      icloudAliasCount,
      okAccountCount,
      errorAccountCount,
      pendingAccountCount,
      disabledAccountCount,
      activeAccountCount,
      latestSyncRaw,
      compositionTotal,
      peakAccountCount,
    };
  }, [accounts, vaultTotal]);

  const totalUnread = useMemo(
    () => Object.values(unreadMap).reduce((sum, u) => sum + (u?.unread || 0), 0),
    [unreadMap]
  );

  const idleRate =
    activeDomains.length > 0 ? Math.round((connectedCount / activeDomains.length) * 100) : 0;
  const idleTone: 'ok' | 'warn' | 'err' | 'muted' =
    activeDomains.length === 0
      ? 'muted'
      : connectedCount === activeDomains.length
        ? 'ok'
        : connectedCount > 0
          ? 'warn'
          : 'err';

  const heroSyncSummary = useMemo<{ dotClass: string; label: string }>(() => {
    if (accounts.length === 0) {
      return { dotClass: '', label: '暂无主号' };
    }
    if (metrics.errorAccountCount > 0) {
      return { dotClass: 'is-err', label: `${metrics.errorAccountCount} 个主号同步异常` };
    }
    if (metrics.pendingAccountCount > 0) {
      return { dotClass: 'is-warn', label: `${metrics.pendingAccountCount} 个主号待同步` };
    }
    if (metrics.activeAccountCount === 0) {
      return { dotClass: '', label: `${metrics.disabledAccountCount} 个主号已停用` };
    }
    if (metrics.disabledAccountCount > 0) {
      return {
        dotClass: '',
        label: `${metrics.okAccountCount} 个正常 · ${metrics.disabledAccountCount} 个已停用`,
      };
    }
    return { dotClass: 'is-ok', label: '全部同步正常' };
  }, [accounts.length, metrics]);

  const customPct =
    metrics.compositionTotal > 0 ? (metrics.customAliasCount / metrics.compositionTotal) * 100 : 0;
  const icloudPct =
    metrics.compositionTotal > 0 ? (metrics.icloudAliasCount / metrics.compositionTotal) * 100 : 0;
  const vaultPct =
    metrics.compositionTotal > 0 ? (vaultTotal / metrics.compositionTotal) * 100 : 0;

  return (
    <>
      <PageTopbar
        title="总览"
        badge={
          <StatusDot
            pill
            tone={sseConnected ? 'ok' : 'warn'}
            label={sseConnected ? '实时推送在线' : '推送重连中'}
            className="max-sm:hidden"
          />
        }
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="op-topbar-btn max-sm:w-[30px] max-sm:px-0"
              onClick={() => loadOverview(false)}
              aria-label="刷新总览"
            >
              <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.7} />
              <span className="hidden sm:inline">刷新</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="op-topbar-btn max-sm:w-[30px] max-sm:px-0"
              onClick={() => setAliasOpen(true)}
              aria-label="新建隐私邮箱"
            >
              <Plus className="size-3.5" strokeWidth={1.7} />
              <span className="hidden sm:inline">新建邮箱</span>
            </Button>
            <Button
              type="button"
              size="sm"
              className="op-topbar-btn max-sm:px-2.5"
              onClick={() => setOnboardOpen(true)}
            >
              <Globe className="size-3.5" strokeWidth={1.7} />
              <span className="hidden sm:inline">一键接入域名</span>
              <span className="sm:hidden">接入</span>
            </Button>
          </>
        }
      />

      <BlurFade duration={0.28} offset={4} blur="3px" className="ov-page">
        {/* Top 12-Col Asymmetric 7:5 Focal Deck */}
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* Left 7 Cols: Pure Porcelain MagicCard + BorderBeam Hero Asset Card */}
          <div className="xl:col-span-7">
            <MagicCard
              className="op-hero-aurora h-full rounded-[12px]"
              gradientSize={260}
              gradientColor="var(--op-recessed)"
              gradientOpacity={0.65}
              gradientFrom="var(--op-border-strong)"
              gradientTo="var(--ds-accent-teal)"
            >
              {!reducedMotion ? (
                <BorderBeam
                  size={120}
                  duration={11}
                  borderWidth={1.3}
                  colorFrom="var(--ds-accent-teal)"
                  colorTo="var(--ds-border-hover)"
                />
              ) : null}
              {loading ? (
                <div className="ov-hero">
                  <div className="flex items-center justify-between gap-2">
                    <Skeleton className="h-5 w-40" />
                    <Skeleton className="h-7 w-28" />
                  </div>
                  <div className="flex items-end justify-between gap-4">
                    <Skeleton className="h-10 w-36" />
                    <Skeleton className="h-8 w-24" />
                  </div>
                  <div className="space-y-2.5">
                    <Skeleton className="h-1.5 w-full" />
                    <Skeleton className="h-4 w-3/4" />
                  </div>
                </div>
              ) : (
                <div className="ov-hero">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] font-medium text-[var(--op-text-2)]">
                        外部隐私邮箱总资产
                      </span>
                      <span className="op-hero-pill">
                        <span
                          className={`op-status-dot ${heroSyncSummary.dotClass}`.trim()}
                          aria-hidden="true"
                        />
                        <span>{heroSyncSummary.label}</span>
                      </span>
                    </div>

                    <button
                      type="button"
                      className="ov-hero-cta"
                      onClick={() => navigate('/aliases')}
                    >
                      <span>进入全部邮箱</span>
                      <ArrowUpRight className="size-3.5" strokeWidth={1.8} />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-end justify-between gap-4">
                    <button
                      type="button"
                      className="ov-hero-metric-btn"
                      onClick={() => navigate('/aliases')}
                    >
                      <span className="ov-hero-num">{externalTotal}</span>
                      <span className="text-[13px] font-medium text-[var(--op-text-2)]">
                        个活跃隐私邮箱
                      </span>
                    </button>

                    <div className="text-right">
                      <div className="text-[17px] leading-tight font-semibold tracking-[-0.015em] text-[var(--op-text-1)] tabular-nums">
                        {totalUnread} 封未读
                      </div>
                      <div className="mt-1 text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                        {metrics.latestSyncRaw
                          ? `最近同步 · ${formatShortTime(metrics.latestSyncRaw)}`
                          : sseConnected
                            ? '实时推送就绪'
                            : '等待推送连接'}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    <div
                      className="ov-composition-track"
                      role="img"
                      aria-label={`资产构成：自建域名 ${metrics.customAliasCount} 个，iCloud 隐私 ${metrics.icloudAliasCount} 个，自用隔离 ${vaultTotal} 个`}
                    >
                      {metrics.customAliasCount > 0 ? (
                        <span
                          className="ov-composition-seg is-custom"
                          style={{ width: `${customPct}%` }}
                        />
                      ) : null}
                      {metrics.icloudAliasCount > 0 ? (
                        <span
                          className="ov-composition-seg is-icloud"
                          style={{ width: `${icloudPct}%` }}
                        />
                      ) : null}
                      {vaultTotal > 0 ? (
                        <span
                          className="ov-composition-seg is-vault"
                          style={{ width: `${vaultPct}%` }}
                        />
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--op-text-2)] tabular-nums">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="size-2 rounded-full bg-[#10b981]" aria-hidden="true" />
                          <span>自建域名</span>
                          <strong className="font-semibold text-[var(--op-text-1)]">
                            {metrics.customAliasCount}
                          </strong>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="size-2 rounded-full bg-[#3b82f6]" aria-hidden="true" />
                          <span>iCloud 隐私</span>
                          <strong className="font-semibold text-[var(--op-text-1)]">
                            {metrics.icloudAliasCount}
                          </strong>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="size-2 rounded-full bg-[#f59e0b]" aria-hidden="true" />
                          <span>自用隔离</span>
                          <strong className="font-semibold text-[var(--op-text-1)]">{vaultTotal}</strong>
                        </span>
                      </div>

                      <span className="font-mono text-[11px] text-[var(--op-text-3)]">
                        总计 {externalTotal + vaultTotal} · {accounts.length} 主号
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </MagicCard>
          </div>

          {/* Right 5 Cols: 2-Up Recessed KPIs + 1-Wide Elevated Maddy IDLE Card */}
          <div className="grid grid-cols-2 gap-3 xl:col-span-5">
            {loading ? (
              <>
                <div className="op-card-recessed space-y-2.5 p-4">
                  <Skeleton className="h-3.5 w-16" />
                  <Skeleton className="h-7 w-12" />
                  <Skeleton className="h-3 w-24" />
                </div>
                <div className="op-card-recessed space-y-2.5 p-4">
                  <Skeleton className="h-3.5 w-16" />
                  <Skeleton className="h-7 w-12" />
                  <Skeleton className="h-3 w-24" />
                </div>
                <div className="op-card col-span-2 flex items-center justify-between p-4">
                  <div className="space-y-2">
                    <Skeleton className="h-3.5 w-32" />
                    <Skeleton className="h-7 w-36" />
                  </div>
                  <Skeleton className="h-7 w-14" />
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="op-card-recessed ov-recessed-kpi"
                  onClick={() => navigate('/accounts')}
                >
                  <span className="text-[12px] font-medium text-[var(--op-text-3)]">
                    已配置主号
                  </span>
                  <span className="text-[24px] leading-tight font-bold tracking-[-0.02em] text-[var(--op-text-1)] tabular-nums">
                    {accounts.length}
                  </span>
                  <span className="truncate text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                    {metrics.customAccountCount} 个自建 · {metrics.icloudAccountCount} 个 iCloud
                  </span>
                </button>

                <button
                  type="button"
                  className="op-card-recessed ov-recessed-kpi"
                  onClick={() => navigate('/vault')}
                >
                  <span className="text-[12px] font-medium text-[var(--op-text-3)]">
                    自用隔离收藏
                  </span>
                  <span className="text-[24px] leading-tight font-bold tracking-[-0.02em] text-[var(--op-text-1)] tabular-nums">
                    {vaultTotal}
                  </span>
                  <span className="truncate text-[11.5px] font-medium text-[var(--op-accent)]">
                    防误删保护已开启
                  </span>
                </button>

                <button
                  type="button"
                  className="op-card ov-idle-card col-span-2"
                  onClick={() => navigate('/settings')}
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="text-[12px] font-medium text-[var(--op-text-3)]">
                      Maddy IDLE 实时监听通道
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[22px] leading-none font-bold tracking-[-0.02em] text-[var(--op-text-1)] tabular-nums">
                        {connectedCount} / {activeDomains.length}
                      </span>
                      <span
                        className={`ov-domain-pill ${
                          idleTone === 'ok'
                            ? 'is-ok'
                            : idleTone === 'err'
                              ? 'is-err'
                              : ''
                        }`}
                        style={
                          idleTone === 'warn'
                            ? {
                                backgroundColor: 'var(--ds-status-warning-bg)',
                                color: 'var(--ds-status-warning-text)',
                              }
                            : idleTone === 'muted'
                              ? {
                                  backgroundColor: 'var(--op-recessed)',
                                  color: 'var(--op-text-3)',
                                }
                              : undefined
                        }
                      >
                        {activeDomains.length === 0
                          ? '待接入'
                          : idleTone === 'ok'
                            ? '100% 在线'
                            : `${idleRate}% 在线`}
                      </span>
                      <span className="text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                        {metrics.errorAccountCount > 0
                          ? `${metrics.errorAccountCount} 同步异常`
                          : metrics.pendingAccountCount > 0
                            ? `${metrics.pendingAccountCount} 待同步`
                            : metrics.disabledAccountCount > 0 && metrics.activeAccountCount === 0
                              ? `${metrics.disabledAccountCount} 已停用`
                              : '0 同步异常'}
                      </span>
                    </div>
                  </div>

                  <div
                    className={`ov-pulse-bars ${
                      idleTone === 'ok'
                        ? 'is-ok'
                        : idleTone === 'warn'
                          ? 'is-warn'
                          : idleTone === 'err'
                            ? 'is-err'
                            : ''
                    }`}
                    aria-hidden="true"
                  >
                    {PULSE_HEIGHTS.map((height, idx) => (
                      <span
                        key={idx}
                        className="ov-pulse-bar"
                        style={{ height: `${height}px` }}
                      />
                    ))}
                  </div>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Bottom 12-Col Asymmetric 7:5 Workspace */}
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-12">
          {/* Left 7 Cols: Account Distribution & Health */}
          <section className="op-card min-w-0 overflow-hidden xl:col-span-7">
            <div className="ov-card-head">
              <div className="min-w-0">
                <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                  主号分布与健康度
                </h2>
                <p className="mt-0.5 text-[11.5px] text-[var(--op-text-3)]">
                  按隐私邮箱规模排序 · 点击进入主号工作台
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 shrink-0 px-2.5 text-[12px]"
                onClick={() => setAccountOpen(true)}
              >
                <Plus className="size-3.5" strokeWidth={1.7} />
                添加主号
              </Button>
            </div>

            <div>
              {loading ? (
                <div className="space-y-3 p-4">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <Skeleton key={i} className="h-11 w-full" />
                  ))}
                </div>
              ) : sortedAccounts.length === 0 ? (
                <p className="py-12 text-center text-[12.5px] text-[var(--op-text-3)]">
                  暂无主号，点击右上角「添加主号」开始配置
                </p>
              ) : (
                <>
                  {sortedAccounts.slice(0, 8).map((acct) => {
                    const custom = isCustomAccount(acct);
                    const status = getAccountStatus(acct);
                    const relayBound = Boolean(
                      !custom &&
                        acct.imap_host &&
                        mailHost &&
                        acct.imap_host.trim().toLowerCase() === mailHost.trim().toLowerCase()
                    );
                    const sharePct =
                      acct.alias_count > 0
                        ? Math.max(4, Math.round((acct.alias_count / metrics.peakAccountCount) * 100))
                        : 0;
                    const subtitleParts = [
                      custom ? '自建域名' : 'iCloud',
                      custom ? 'Maddy IDLE' : relayBound ? '已绑定转发' : null,
                      formatShortTime(acct.last_synced_at),
                    ].filter(Boolean);

                    return (
                      <button
                        key={acct.id}
                        type="button"
                        className="ov-list-row"
                        onClick={() => navigate(`/accounts/${acct.id}`)}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <span className="ov-icon-box" aria-hidden="true">
                            {custom ? (
                              <Globe className="size-4" strokeWidth={1.7} />
                            ) : (
                              <Layers className="size-4" strokeWidth={1.7} />
                            )}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-mono text-[13px] font-semibold text-[var(--op-text-1)]">
                              {formatAccountDisplay(acct)}
                            </div>
                            <div className="mt-0.5 truncate text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                              {subtitleParts.join(' · ')}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-3 sm:gap-4">
                          <div className="ov-bar-track hidden sm:block" aria-hidden="true">
                            <div
                              className={`ov-bar-fill ${status.tone === 'err' ? 'is-err' : ''}`}
                              style={{ width: `${sharePct}%` }}
                            />
                          </div>
                          <span className="min-w-10 text-right font-mono text-[12.5px] font-semibold text-[var(--op-text-1)] tabular-nums">
                            {acct.alias_count}
                          </span>
                          <div className="w-14 text-right">
                            <StatusDot tone={status.tone} label={status.label} />
                          </div>
                        </div>
                      </button>
                    );
                  })}

                  {sortedAccounts.length > 8 ? (
                    <div
                      className="flex items-center justify-between border-t px-4 py-2.5 text-[12px]"
                      style={{
                        borderColor: 'var(--op-border-subtle)',
                        backgroundColor: 'var(--op-recessed)',
                      }}
                    >
                      <span className="text-[var(--op-text-3)] tabular-nums">
                        已显示前 8 个主号，共 {sortedAccounts.length} 个
                      </span>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 font-medium text-[var(--op-text-1)] hover:underline"
                        onClick={() => navigate('/accounts')}
                      >
                        查看全部
                        <ArrowUpRight className="size-3.5" strokeWidth={1.7} />
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </section>

          {/* Right 5 Cols: Domain IDLE Listeners */}
          <section className="op-card min-w-0 overflow-hidden xl:col-span-5">
            <div className="ov-card-head">
              <div className="min-w-0">
                <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                  域名 IDLE 监听
                </h2>
                <p className="mt-0.5 truncate font-mono text-[11.5px] text-[var(--op-text-3)]">
                  {mailHost ? `MX: ${mailHost}` : 'Maddy 中转箱推送状态'}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 shrink-0 px-2.5 text-[12px]"
                onClick={() => setOnboardOpen(true)}
              >
                <Plus className="size-3.5" strokeWidth={1.7} />
                接入
              </Button>
            </div>

            <div>
              {loading ? (
                <div className="space-y-3 p-4">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className="h-11 w-full" />
                  ))}
                </div>
              ) : activeDomains.length === 0 ? (
                <p className="py-12 text-center text-[12.5px] text-[var(--op-text-3)]">
                  暂无活跃自定义域名
                </p>
              ) : (
                activeDomains.map((d) => {
                  const connected = Boolean(d.idle?.connected);
                  const aliasCount = d.accounts?.[0]?.alias_count ?? 0;
                  const mailbox = d.idle?.mailbox || `inbox@${d.domain}`;
                  const linkedAccountId = d.accounts?.[0]?.account_id;
                  const statusNode = (
                    <span className={`ov-domain-pill ${connected ? 'is-ok' : 'is-err'}`}>
                      <span
                        className={`op-status-dot ${connected ? 'is-ok' : 'is-err'}`}
                        aria-hidden="true"
                      />
                      <span>{connected ? '监听中' : '异常'}</span>
                    </span>
                  );

                  const rowContent = (
                    <>
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <span className="ov-icon-box" aria-hidden="true">
                          <Globe className="size-4" strokeWidth={1.7} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-[13px] font-semibold text-[var(--op-text-1)]">
                            {d.domain}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11.5px] text-[var(--op-text-3)]">
                            {mailbox}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2.5">
                        <span className="text-[12px] text-[var(--op-text-3)] tabular-nums">
                          {aliasCount} 邮箱
                        </span>
                        {!connected && d.idle?.last_error ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>{statusNode}</span>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-[300px] break-all">
                              {d.idle.last_error}
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          statusNode
                        )}
                      </div>
                    </>
                  );

                  if (linkedAccountId) {
                    return (
                      <button
                        key={d.domain}
                        type="button"
                        className="ov-list-row"
                        onClick={() => navigate(`/accounts/${linkedAccountId}`)}
                      >
                        {rowContent}
                      </button>
                    );
                  }

                  return (
                    <div key={d.domain} className="ov-list-row">
                      {rowContent}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>

        <DomainOnboardModal
          open={onboardOpen}
          mailHost={mailHost}
          onOpenChange={setOnboardOpen}
          onSuccess={() => loadOverview(true)}
        />
        <AccountModal
          open={accountOpen}
          defaultMailHost={mailHost}
          onOpenChange={setAccountOpen}
          onSuccess={() => loadOverview(true)}
        />
        <AliasCreateModal
          open={aliasOpen}
          accounts={accounts}
          onOpenChange={setAliasOpen}
          onSuccess={() => loadOverview(true)}
        />
      </BlurFade>
    </>
  );
}
