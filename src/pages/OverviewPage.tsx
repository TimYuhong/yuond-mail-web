import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { Globe, Layers, Mail, Plus, Radio, RefreshCw, Star } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { MetricListRow, SectionCardHeading, StatKpiCard } from '@/design-system/patterns';
import { DomainOnboardModal } from '../components/DomainOnboardModal';
import { AccountModal } from '../components/AccountModal';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime, isCustomAccount } from '../lib/format';
import type { Account, DomainEntry } from '../lib/types';

function distributionStyle(count: number, peak: number): CSSProperties {
  return { '--alias-share': `${(count / peak) * 100}%` } as CSSProperties;
}

export function OverviewPage() {
  const navigate = useNavigate();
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

  const activeDomains = domains.filter(
    (d) => (Array.isArray(d.accounts) && d.accounts.length > 0) || Boolean(d.idle?.connected)
  );
  const connectedCount = activeDomains.filter((d) => d.idle?.connected).length;
  const peak = Math.max(
    1,
    ...accounts.map((a) => a.alias_count),
    ...activeDomains.map((d) => d.accounts?.[0]?.alias_count ?? 0)
  );
  const totalUnread = Object.values(unreadMap).reduce((sum, u) => sum + (u?.unread || 0), 0);

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">总览</h1>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--ds-text-muted)' }}>
            邮箱分布与收信状态
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => loadOverview(false)}>
            <RefreshCw className="size-3.5" strokeWidth={1.7} />
            刷新
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setAliasOpen(true)}>
            <Plus className="size-3.5" strokeWidth={1.7} />
            新建邮箱
          </Button>
          <Button type="button" size="sm" onClick={() => setOnboardOpen(true)}>
            <Globe className="size-3.5" strokeWidth={1.7} />
            一键接入域名
          </Button>
        </div>
      </div>

      {/* Show the actual counts immediately, including after a manual refresh. */}
      <div className="overview-stats grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {loading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="gap-3 p-4">
              <Skeleton className="h-7 w-20" />
              <Skeleton className="h-5 w-24" />
            </Card>
          ))
        ) : (
          <>
            <StatKpiCard
              spotlight
              tone="teal"
              icon={<Mail className="size-[18px]" strokeWidth={1.7} />}
              value={externalTotal}
              label="外部隐私邮箱"
              period={`${totalUnread} 封未读`}
              onClick={() => navigate('/aliases')}
            />
            <StatKpiCard
              tone="blue"
              icon={<Layers className="size-[18px]" strokeWidth={1.7} />}
              value={accounts.length}
              label="已配置主号"
              period={`${accounts.filter(isCustomAccount).length} 个自建主号`}
              onClick={() => navigate('/accounts')}
            />
            <StatKpiCard
              tone="gold"
              icon={<Star className="size-[18px]" strokeWidth={1.7} />}
              value={vaultTotal}
              label="自用隔离邮箱"
              period="防误删已开启"
              onClick={() => navigate('/vault')}
            />
            <StatKpiCard
              tone={
                connectedCount === activeDomains.length && activeDomains.length > 0 ? 'teal' : 'coral'
              }
              icon={<Radio className="size-[18px]" strokeWidth={1.7} />}
              value={`${connectedCount}/${activeDomains.length}`}
              label="IDLE 监听"
              period={sseConnected ? 'SSE 在线推送' : '等待重连'}
              onClick={() => navigate('/settings')}
            />
          </>
        )}
      </div>

      <div className="grid grid-cols-1 items-start gap-3 sm:gap-4 min-[1120px]:grid-cols-2">
        <Card className="min-w-0 gap-3 p-4 sm:p-5">
          <SectionCardHeading
            className="ds-tabular-badge ds-heading-safe"
            title="域名监听"
            subtitle={mailHost ? `MX 主机：${mailHost}` : 'Maddy 中转箱推送状态'}
            badge={`${connectedCount} 在线`}
            rightSlot={
              <Button type="button" variant="outline" size="xs" onClick={() => setOnboardOpen(true)}>
                <Plus className="size-3" strokeWidth={1.7} />
                接入
              </Button>
            }
          />
          <CardContent className="overview-list p-0">
            {loading ? (
              <Skeleton className="h-64 w-full" />
            ) : activeDomains.length === 0 ? (
              <p className="py-8 text-center text-xs" style={{ color: 'var(--ds-text-muted)' }}>
                暂无活跃自定义域名
              </p>
            ) : (
              activeDomains.map((d) => (
                <div key={d.domain} style={distributionStyle(d.accounts?.[0]?.alias_count ?? 0, peak)}>
                  <MetricListRow
                    className={d.idle?.connected ? 'overview-ok' : 'overview-error'}
                    density="comfortable"
                    icon={<Globe className="size-4" strokeWidth={1.7} />}
                    tone={d.idle?.connected ? 'teal' : 'coral'}
                    title={d.domain}
                    subtitle={d.idle?.mailbox || `inbox@${d.domain}`}
                    value={`${d.accounts?.[0]?.alias_count ?? 0} 个`}
                    badge={d.idle?.connected ? '监听中' : '异常'}
                    onClick={
                      d.accounts?.[0]
                        ? () => navigate(`/accounts/${d.accounts[0].account_id}`)
                        : undefined
                    }
                  />
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card className="min-w-0 gap-3 p-4 sm:p-5">
          <SectionCardHeading
            className="ds-heading-safe"
            title="主号概览"
            subtitle="邮箱数量与最近同步时间"
            rightSlot={
              <Button type="button" variant="outline" size="xs" onClick={() => setAccountOpen(true)}>
                <Plus className="size-3" strokeWidth={1.7} />
                添加主号
              </Button>
            }
          />
          <CardContent className="overview-list p-0">
            {loading ? (
              <Skeleton className="h-64 w-full" />
            ) : accounts.length === 0 ? (
              <p className="py-8 text-center text-xs" style={{ color: 'var(--ds-text-muted)' }}>
                暂无主号
              </p>
            ) : (
              accounts.slice(0, 8).map((acct) => {
                const custom = isCustomAccount(acct);
                const ok = acct.last_sync_status === 'ok';
                return (
                  <div key={acct.id} style={distributionStyle(acct.alias_count, peak)}>
                    <MetricListRow
                      className={ok ? 'overview-ok' : 'overview-error'}
                      density="comfortable"
                      icon={
                        custom ? (
                          <Globe className="size-4" strokeWidth={1.7} />
                        ) : (
                          <Layers className="size-4" strokeWidth={1.7} />
                        )
                      }
                      tone={ok ? (custom ? 'teal' : 'blue') : 'coral'}
                      title={formatAccountDisplay(acct)}
                      subtitle={`${custom ? '自建域名' : 'iCloud'} · ${formatShortTime(acct.last_synced_at)}`}
                      value={`${acct.alias_count} 个`}
                      badge={ok ? '正常' : '异常'}
                      onClick={() => navigate(`/accounts/${acct.id}`)}
                    />
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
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
  );
}
