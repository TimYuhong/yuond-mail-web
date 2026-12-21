import { useCallback, useEffect, useState } from 'react';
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
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import type { Account, DomainEntry } from '../lib/types';

export function OverviewPage() {
  const navigate = useNavigate();
  const { unreadMap, sseConnected } = useAuth();
  const reducedMotion = usePrefersReducedMotion();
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
  const totalUnread = Object.values(unreadMap).reduce((sum, u) => sum + (u?.unread || 0), 0);

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">总览</h1>
          <p className="mt-0.5 text-xs" style={{ color: 'var(--ds-text-muted)' }}>
            实时掌控主号、域名 IDLE 监听与隐私邮箱分布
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

      {/* KPI Row using original StatKpiCard + NumberTicker + MagicCard spotlight */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {loading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="p-4 sm:p-5">
              <Skeleton className="size-9 rounded-[var(--ds-radius-control)]" />
              <Skeleton className="mt-4 h-7 w-20" />
              <Skeleton className="mt-2 h-3 w-24" />
            </Card>
          ))
        ) : (
          <>
            <StatKpiCard
              spotlight
              animated={!reducedMotion}
              tone="teal"
              icon={<Mail className="size-[18px]" strokeWidth={1.7} />}
              value={externalTotal}
              label="外部隐私邮箱"
              period={totalUnread > 0 ? `${totalUnread} 封未读` : '实时同步'}
              onClick={() => navigate('/aliases')}
            />
            <StatKpiCard
              animated={!reducedMotion}
              tone="blue"
              icon={<Layers className="size-[18px]" strokeWidth={1.7} />}
              value={accounts.length}
              label="已配置主号"
              period={`含 ${accounts.filter(isCustomAccount).length} 个自定义域名`}
              onClick={() => navigate('/accounts')}
            />
            <StatKpiCard
              animated={!reducedMotion}
              tone="gold"
              icon={<Star className="size-[18px]" strokeWidth={1.7} />}
              value={vaultTotal}
              label="自用隔离邮箱"
              period="已防误删隔离"
              onClick={() => navigate('/vault')}
            />
            <StatKpiCard
              tone={connectedCount === activeDomains.length && activeDomains.length > 0 ? 'teal' : 'coral'}
              icon={<Radio className="size-[18px]" strokeWidth={1.7} />}
              value={`${connectedCount}/${activeDomains.length}`}
              label="域名 IDLE 监听"
              period={sseConnected ? 'SSE 在线推送' : '等待重连'}
              onClick={() => navigate('/settings')}
            />
          </>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-2">
        <Card className="p-4 sm:p-5">
          <SectionCardHeading
            className="ds-tabular-badge ds-heading-safe"
            title="域名 IDLE 实时监听"
            subtitle={mailHost ? `MX 主机：${mailHost}` : 'Maddy 中转箱推送状态'}
            badge={`${connectedCount} 在线`}
            rightSlot={
              <Button type="button" variant="outline" size="xs" onClick={() => setOnboardOpen(true)}>
                <Plus className="size-3" strokeWidth={1.7} />
                接入
              </Button>
            }
          />
          <CardContent className="mt-4 space-y-1 p-0">
            {activeDomains.length === 0 ? (
              <p className="py-8 text-center text-xs" style={{ color: 'var(--ds-text-muted)' }}>
                暂无活跃自定义域名
              </p>
            ) : (
              activeDomains.map((d) => (
                <MetricListRow
                  key={d.domain}
                  icon={<Globe className="size-4" strokeWidth={1.7} />}
                  tone={d.idle?.connected ? 'teal' : 'coral'}
                  title={d.domain}
                  subtitle={d.idle?.mailbox || `inbox@${d.domain}`}
                  value={`${d.accounts?.[0]?.alias_count ?? 0} 个`}
                  badge={d.idle?.connected ? '监听中' : '异常'}
                  onClick={() => {
                    const aid = d.accounts?.[0]?.account_id;
                    if (aid) navigate(`/accounts/${aid}`);
                  }}
                />
              ))
            )}
          </CardContent>
        </Card>

        <Card className="p-4 sm:p-5">
          <SectionCardHeading
            className="ds-heading-safe"
            title="主号概览"
            subtitle="点击进入对应主号管理与批量生成"
            rightSlot={
              <Button type="button" variant="outline" size="xs" onClick={() => setAccountOpen(true)}>
                <Plus className="size-3" strokeWidth={1.7} />
                添加主号
              </Button>
            }
          />
          <CardContent className="mt-4 space-y-1 p-0">
            {accounts.length === 0 ? (
              <p className="py-8 text-center text-xs" style={{ color: 'var(--ds-text-muted)' }}>
                暂无主号
              </p>
            ) : (
              accounts.slice(0, 8).map((acct) => {
                const custom = isCustomAccount(acct);
                const ok = acct.last_sync_status === 'ok';
                return (
                  <MetricListRow
                    key={acct.id}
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
