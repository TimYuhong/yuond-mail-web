import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Globe, Plus, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import './overview-r51.css';
import { AccountModal } from '../components/AccountModal';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { DomainOnboardModal } from '../components/DomainOnboardModal';
import { StatusDot, type StatusDotTone } from '../components/MailBadges';
import { useAuthCore, useUnreadMap } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime, isCustomAccount } from '../lib/format';
import type { Account, DomainEntry } from '../lib/types';

const ACCOUNT_LIMIT = 8;

function LetterArtwork() {
  return (
    <svg className="yu-letter" viewBox="0 0 270 210" aria-hidden="true" fill="none" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="yu-interior" x1=".15" y1="0" x2=".45" y2="1">
          <stop stopColor="#d5e6ff" />
          <stop offset=".46" stopColor="#91b1eb" />
          <stop offset="1" stopColor="#315aa3" />
        </linearGradient>
        <linearGradient id="yu-paper" x1=".24" y1=".05" x2=".42" y2="1">
          <stop stopColor="#fffdfa" />
          <stop offset=".37" stopColor="#fffefb" />
          <stop offset=".71" stopColor="#e4eaf6" />
          <stop offset="1" stopColor="#bbcee8" />
        </linearGradient>
        <linearGradient id="yu-stamp" x1=".23" y1="0" x2=".73" y2="1">
          <stop stopColor="#ffcc88" />
          <stop offset=".56" stopColor="#fd9961" />
          <stop offset="1" stopColor="#ea7553" />
        </linearGradient>
        <linearGradient id="yu-base" x1=".25" y1="0" x2=".55" y2="1">
          <stop stopColor="#9fbff5" />
          <stop offset=".58" stopColor="#6d9dea" />
          <stop offset="1" stopColor="#4475c6" />
        </linearGradient>
        <linearGradient id="yu-left" x1=".55" y1=".07" x2=".14" y2=".97">
          <stop stopColor="#e5f1ff" />
          <stop offset=".52" stopColor="#b0cffd" />
          <stop offset="1" stopColor="#78a3ea" />
        </linearGradient>
        <linearGradient id="yu-right" x1=".74" y1=".2" x2=".17" y2=".86">
          <stop stopColor="#b4d6ff" />
          <stop offset=".48" stopColor="#7eaaf3" />
          <stop offset="1" stopColor="#497cda" />
        </linearGradient>
        <linearGradient id="yu-fold" x1=".2" y1="1" x2=".58" y2="0">
          <stop stopColor="#6a95da" />
          <stop offset=".55" stopColor="#83aeef" />
          <stop offset="1" stopColor="#96b9ef" />
        </linearGradient>
        <linearGradient id="yu-rim" x2=".33" y2="1">
          <stop stopColor="#fff" />
          <stop offset="1" stopColor="#c4d9ff" />
        </linearGradient>
        <linearGradient id="yu-ink">
          <stop stopColor="#273d62" />
          <stop offset="1" stopColor="#51678e" />
        </linearGradient>
        <filter id="yu-blur" x="-60%" y="-200%" width="220%" height="500%">
          <feGaussianBlur stdDeviation="6" />
        </filter>
        <filter id="yu-shadow" x="-50%" y="-45%" width="200%" height="215%">
          <feDropShadow dx="2" dy="8" stdDeviation="9" floodColor="#223f75" floodOpacity=".16" />
          <feDropShadow dx="0" dy="2" stdDeviation="2" floodColor="#294477" floodOpacity=".13" />
        </filter>
        <filter id="yu-cast" x="-40%" y="-40%" width="180%" height="190%">
          <feDropShadow dx="-1" dy="3" stdDeviation="3" floodColor="#1b477b" floodOpacity=".24" />
        </filter>
        <path id="yu-pocket" d="M55 81L137 136L219 81V165Q219 178 206 178H68Q55 178 55 165Z" />
        <clipPath id="yu-cut">
          <use href="#yu-pocket" />
        </clipPath>
        <mask id="yu-tooth">
          <rect x="0" width="36" height="40" fill="white" />
          <path d="M0 0H36V40H0Z" stroke="black" strokeWidth="3.3" strokeLinecap="round" strokeDasharray=".03 3.97" />
        </mask>
      </defs>
      <ellipse className="yu-shadow" cx="137" cy="187" rx="66" ry="6" fill="#335084" fillOpacity=".12" filter="url(#yu-blur)" />
      <g className="yu-hover">
        <g transform="rotate(-10 137 112)">
          <g filter="url(#yu-shadow)">
            <path d="M55 83Q55 79 59 76L126 27Q137 18 148 27L215 76Q219 79 219 83V158H55Z" fill="url(#yu-interior)" stroke="#97b8ea" strokeWidth=".8" />
            <path d="M56 81L129 28Q137 21 145 28L217 80" stroke="#f5faff" strokeOpacity=".75" strokeWidth="1.3" />
            <g className="yu-insert">
              <g transform="rotate(5 132 93)">
                <rect x="67" y="43" width="140" height="112" rx="8" fill="#dae6fa" stroke="#bdcfea" />
                <rect x="67" y="41" width="140" height="112" rx="8" fill="url(#yu-paper)" stroke="#ffffff" strokeWidth="1.4" />
                <g transform="translate(161 51)">
                  <g mask="url(#yu-tooth)">
                    <path d="M0 0H36V40H0Z" fill="url(#yu-stamp)" />
                    <path d="M4 4H32V36H4Z" stroke="#fff7e4" strokeWidth=".75" />
                    <circle cx="18" cy="20" r="10.5" fill="#fff8dd" fillOpacity=".21" />
                    <path d="M8 16L26.6 11L17.5 29L16.8 21.4L8 16Z" fill="#fff9ea" />
                    <path d="M16.8 21.4L26.6 11L12.5 19.7L13.6 24.5Z" fill="#ffd3aa" />
                  </g>
                </g>
                <g fill="url(#yu-ink)" transform="translate(80 57)">
                  <path d="M0 0H5L10 5L15 0H20L12 8V14H8V8Z" />
                  <rect y="23" width="48" height="3" rx="1.5" opacity=".28" />
                  <rect y="30" width="34" height="3" rx="1.5" opacity=".23" />
                </g>
                <g transform="rotate(-9 157 84)" stroke="#636573" strokeWidth="1.15" opacity=".65" fill="none">
                  <circle cx="159" cy="83" r="12.5" />
                  <circle cx="159" cy="83" r="9.5" strokeDasharray="1.3 1.8" />
                  <path d="M153 79L159 85L165 79M159 85V90" strokeWidth="1.9" />
                  <path d="M171 78C181 70 188 83 199 76M172 82C182 74 189 87 200 80M172 86C182 78 189 91 200 84" strokeLinecap="round" />
                </g>
                <g fill="#879ebf">
                  <rect x="100" y="102" width="41" height="5" rx="2.5" />
                  <circle cx="148" cy="104.5" r="2.4" />
                  <circle cx="156" cy="104.5" r="2.4" />
                  <circle cx="164" cy="104.5" r="2.4" />
                </g>
              </g>
            </g>
            <use href="#yu-pocket" fill="url(#yu-base)" stroke="#5982c2" strokeWidth="1" />
            <g clipPath="url(#yu-cut)">
              <path d="M55 81L138 141L219 81V181H55Z" fill="url(#yu-fold)" />
              <path d="M55 178L123 125Q136 114 151 125L219 178" fill="none" stroke="#ffffff" opacity=".3" strokeWidth="1.3" />
              <path d="M53 77L131 130Q136 133 136 143V178H57Q53 178 53 170Z" fill="url(#yu-left)" />
              <path d="M224 76L142 132Q138 136 138 143V180H224Z" fill="url(#yu-right)" />
              <path d="M53 176L116 125L131 135Q135 137 135 143V178H54Z" fill="#ebf4ff" opacity=".24" />
              <path d="M221 176L159 123L145 133Q138 136 138 143V178H220Z" fill="#cde3ff" opacity=".22" />
            </g>
            <path d="M55 81V165Q55 177 68 177H206Q218 177 218 165V81" stroke="url(#yu-rim)" strokeOpacity=".72" strokeWidth="1.25" />
            <path d="M56 81L128 130Q137 136 146 130L218 81" stroke="#456cc4" strokeOpacity=".38" strokeWidth="5" filter="url(#yu-cast)" />
            <path d="M55.2 80.3L128 128Q137 134 146 128L218.8 80.3L215 88L146 136Q140 140 140 148V178H134V148Q134 140 128 136L59 88Z" fill="url(#yu-rim)" />
            <path d="M55 81L128 130Q137 136 146 130L219 81" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
          </g>
        </g>
      </g>
    </svg>
  );
}

function MetricCard({
  to, state, title, icon, value, children,
}: {
  to: string;
  state?: { quickFilter: 'unread' };
  title: string;
  icon: ReactNode;
  value: ReactNode;
  children: ReactNode;
}) {
  return (
    <Link to={to} state={state} className="r51-card r51-metric">
      <span className="r51-label">
        <span className="r51-icon" aria-hidden="true">
          <svg viewBox="0 0 30 30" fill="currentColor">{icon}</svg>
        </span>
        {title}
      </span>
      <span className="r51-value">
        <strong>{value}</strong>
        <small>{children}</small>
      </span>
    </Link>
  );
}

function TableLoading() {
  return (
    <div className="space-y-3 p-3" aria-hidden="true">
      {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-11 w-full" />)}
    </div>
  );
}

function getAccountStatus(acct: Account): { tone: StatusDotTone; label: string } {
  if (!acct.enabled) return { tone: 'muted', label: '已停用' };
  if (acct.last_sync_status === 'ok') return { tone: 'ok', label: '正常' };
  if (acct.last_sync_status === 'error') return { tone: 'err', label: '异常' };
  return { tone: 'warn', label: '待同步' };
}

function UnreadCount() {
  const unreadMap = useUnreadMap();
  return useMemo(
    () => Object.values(unreadMap).reduce((sum, u) => sum + (u?.unread || 0), 0),
    [unreadMap]
  );
}

export function OverviewPage() {
  const reducedMotion = usePrefersReducedMotion();
  const { sseConnected } = useAuthCore();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [domains, setDomains] = useState<DomainEntry[] | null>(null);
  const [mailHost, setMailHost] = useState('');
  const [externalTotal, setExternalTotal] = useState<number | null>(null);
  const [vaultTotal, setVaultTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);

  const [onboardOpen, setOnboardOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [aliasOpen, setAliasOpen] = useState(false);

  const requestId = useRef(0);

  const loadOverview = useCallback(async (silent = false) => {
    const id = ++requestId.current;
    if (!silent) setLoading(true);
    try {
      const [accts, aliasRes, vaultRes, domRes] = await Promise.all([
        api.listAccounts(),
        api.listAliases({ limit: 1, offset: 0 }),
        api.listVault().catch((err: unknown) => err instanceof Error ? err : new Error('加载收藏失败')),
        api.listDomains().catch((err: unknown) => err instanceof Error ? err : new Error('加载域名失败')),
      ]);
      if (id !== requestId.current) return;
      setAccounts(accts);
      setExternalTotal(aliasRes.pagination.total);
      if (vaultRes instanceof Error) {
        setVaultTotal(null);
        if (!silent) toast.error(vaultRes.message);
      } else {
        const count = vaultRes.total_vault_count;
        setVaultTotal(count == null ? null : Number(count));
      }
      if (domRes instanceof Error) {
        setDomains(null);
        setMailHost('');
        if (!silent) toast.error(domRes.message);
      } else {
        setDomains(Array.isArray(domRes.domains) ? domRes.domains : null);
        setMailHost(domRes.mail_host || '');
      }
    } catch (err) {
      if (id === requestId.current && !silent) {
        toast.error(err instanceof Error ? err.message : '加载总览失败');
      }
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOverview();
    return () => {
      requestId.current++;
    };
  }, [loadOverview]);

  const activeDomains = useMemo(
    () => (domains ?? [])
      .filter((d) => d.accounts?.length || d.idle?.connected)
      .sort((a, b) => (b.accounts?.[0]?.alias_count ?? 0) - (a.accounts?.[0]?.alias_count ?? 0)),
    [domains]
  );
  const connectedCount = activeDomains.filter((d) => d.idle?.connected).length;
  const unknownCount = activeDomains.filter((d) => d.idle?.connected == null).length;
  const sortedAccounts = useMemo(
    () => [...accounts].sort((a, b) => b.alias_count - a.alias_count),
    [accounts]
  );
  const peakCount = sortedAccounts[0]?.alias_count || 1;
  const { customCount, customAliases, cloudAliases } = useMemo(() => {
    let customCount = 0;
    let customAliases = 0;
    let cloudAliases = 0;
    for (const account of accounts) {
      if (isCustomAccount(account)) {
        customCount++;
        customAliases += account.alias_count;
      } else {
        cloudAliases += account.alias_count;
      }
    }
    return { customCount, customAliases, cloudAliases };
  }, [accounts]);

  const composition = [
    { label: 'iCloud 隐私', count: cloudAliases, color: '#93b6e8' },
    { label: '自建域名', count: customAliases, color: '#93c9bf' },
    { label: '自用隔离', count: vaultTotal, color: '#efbf79' },
  ];

  return (
    <>
      <PageTopbar
        flush
        title="总览"
        badge={
          <StatusDot
            pill
            tone={sseConnected ? 'ok' : 'warn'}
            label={sseConnected ? '实时推送在线' : '推送重连中'}
            className={sseConnected ? 'sr-only' : 'max-lg:hidden'}
          />
        }
        actions={
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="r51-action max-sm:size-8 max-sm:px-0"
              onClick={() => loadOverview(false)}
              disabled={loading}
              aria-label="刷新总览"
            >
              <RefreshCw className={`size-3.5 ${loading && !reducedMotion ? 'animate-spin' : ''}`} strokeWidth={1.7} />
              <span className="hidden sm:inline">刷新</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="r51-action max-sm:size-8 max-sm:px-0"
              onClick={() => setAliasOpen(true)}
              aria-label="新建隐私邮箱"
            >
              <Plus className="size-3.5" strokeWidth={1.7} />
              <span className="hidden sm:inline">新建邮箱</span>
            </Button>
            <Button
              type="button"
              size="sm"
              className="r51-action rounded-full"
              onClick={() => setOnboardOpen(true)}
              aria-label="接入域名"
            >
              <Globe className="size-3.5" strokeWidth={1.7} />
              <span className="hidden sm:inline">接入域名</span>
              <span className="sm:hidden">接入</span>
            </Button>
          </>
        }
      />

      <div className="r51-overview" data-reduced-motion={reducedMotion} aria-busy={loading}>
        <div className="r51-summary">
          {loading ? (
            <>
              <div className="r51-card r51-hero" aria-hidden="true">
                <Skeleton className="h-5 w-36" />
                <Skeleton className="mt-5 h-16 w-32" />
                <Skeleton className="mt-auto h-2 w-full" />
                <Skeleton className="mt-4 h-5 w-3/4" />
              </div>
              <div className="r51-metrics" aria-hidden="true">
                {Array.from({ length: 4 }, (_, i) => (
                  <div key={i} className="r51-card r51-metric">
                    <Skeleton className="h-6 w-2/3" />
                    <Skeleton className="h-8 w-1/3" />
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              <Link className="r51-card r51-hero" to="/aliases">
                <span className="r51-label">
                  活跃外部隐私邮箱 <ArrowUpRight size={15} strokeWidth={1.7} aria-hidden="true" />
                  <span className="sr-only">进入全部邮箱</span>
                </span>
                <strong className="r51-total" data-long={String(externalTotal ?? '').length > 4}>{externalTotal ?? '—'}</strong>
                <span className="r51-sub">
                  {externalTotal === null ? '加载失败，请刷新' : (
                    <>
                      {vaultTotal !== null && <span>总计 {externalTotal + vaultTotal} 个地址</span>}
                      <span>{accounts.length} 个主号</span>
                    </>
                  )}
                </span>
                <LetterArtwork />
                {externalTotal !== null && (
                  <span className="r51-breakdown">
                    <span className="r51-track" aria-hidden="true">
                      {vaultTotal !== null && composition.map(({ label, count, color }) =>
                        count !== null && count > 0 ? (
                          <span key={label} style={{ flex: count, backgroundColor: color }} />
                        ) : null
                      )}
                    </span>
                    <span className="r51-legend">
                      {composition.map(({ label, count, color }) => (
                        <span key={label}>
                          <i aria-hidden="true" style={{ backgroundColor: color }} />
                          {label} <b>{count ?? '—'}</b>
                        </span>
                      ))}
                    </span>
                  </span>
                )}
              </Link>

              <div className="r51-metrics">
                <MetricCard
                  to="/aliases"
                  state={{ quickFilter: 'unread' }}
                  title="未读邮件"
                  value={<UnreadCount />}
                  icon={
                    <>
                      <rect x="3" y="6" width="24" height="19" rx="4" opacity=".76" />
                      <path d="M4 9L15 17L26 9" fill="none" stroke="white" strokeWidth="1.7" />
                      <circle cx="24" cy="6" r="5" stroke="white" strokeWidth="2" />
                    </>
                  }
                >
                  查看未读邮件 ›
                </MetricCard>
                <MetricCard
                  to="/accounts"
                  title="已配置主号"
                  value={externalTotal === null ? '—' : accounts.length}
                  icon={
                    <>
                      <g opacity=".48">
                        <circle cx="21" cy="10" r="5.6" />
                        <rect x="13" y="16" width="16" height="9" rx="5" />
                      </g>
                      <circle cx="11" cy="10" r="6" />
                      <path d="M1 24C1 13 21 13 21 24Q21 26 19 26H3Q1 26 1 24" />
                    </>
                  }
                >
                  {externalTotal === null ? '加载失败' : `${customCount} 自建 + ${accounts.length - customCount} iCloud`}
                </MetricCard>
                <MetricCard
                  to="/vault"
                  title="自用隔离收藏"
                  value={vaultTotal ?? '—'}
                  icon={
                    <>
                      <path d="M15 2L19 10L29 12L22 19L23 28L15 24L7 28L8 19L1 12L11 10Z" />
                      <path d="M15 2V24L7 28L8 19L1 12L11 10Z" fill="white" opacity=".38" />
                    </>
                  }
                >
                  {vaultTotal === null ? '加载失败' : '查看防误删隔离库 ›'}
                </MetricCard>
                <MetricCard
                  to="/settings"
                  title="Maddy IDLE 实时通道"
                  value={domains === null ? '—' : (
                    <>{connectedCount}<span className="r51-ratio"> / {activeDomains.length}</span></>
                  )}
                  icon={
                    <>
                      <rect x="3" y="18" width="4.5" height="9" rx="2" opacity=".46" />
                      <rect x="10" y="13" width="4.5" height="14" rx="2" opacity=".63" />
                      <rect x="17" y="8" width="4.5" height="19" rx="2" opacity=".8" />
                      <rect x="24" y="3" width="4.5" height="24" rx="2" />
                    </>
                  }
                >
                  {domains === null ? '加载失败' : activeDomains.length === 0 ? '待接入' : (
                    <>
                      <span className={activeDomains.length <= 5 && !unknownCount ? 'sr-only' : undefined}>
                        {
                          unknownCount > 0
                            ? `${unknownCount} 个状态未知`
                            : `${Math.round((connectedCount / activeDomains.length) * 100)}% 在线`
                        }
                      </span>
                      {activeDomains.length <= 5 && !unknownCount && (
                        <span className="r51-lights" aria-hidden="true">
                          {activeDomains.map((d) => (
                            <i key={d.domain} data-connected={d.idle?.connected} />
                          ))}
                        </span>
                      )}
                    </>
                  )}
                </MetricCard>
              </div>
            </>
          )}
        </div>

        <section className="r51-card r51-panel">
          <div className="r51-heading">
            <h2 id="r51-accounts">主号分布与同步状态</h2>
            <Button type="button" variant="outline" size="sm" onClick={() => setAccountOpen(true)}>
              <Plus className="size-3.5" strokeWidth={1.7} /> 添加主号
            </Button>
          </div>
          {loading ? <TableLoading /> : externalTotal === null ? (
            <p className="r51-empty">主号加载失败，请刷新重试</p>
          ) : sortedAccounts.length === 0 ? (
            <p className="r51-empty">暂无主号，点击右上角「添加主号」开始配置</p>
          ) : (
            <>
              <table aria-labelledby="r51-accounts">
                <thead>
                  <tr><th>主号</th><th>邮箱数量</th><th>同步状态</th></tr>
                </thead>
                <tbody>
                  {sortedAccounts.slice(0, ACCOUNT_LIMIT).map((acct) => {
                    const status = getAccountStatus(acct);
                    const name = formatAccountDisplay(acct);
                    const custom = isCustomAccount(acct);
                    const relayBound = !custom && mailHost &&
                      acct.imap_host?.trim().toLowerCase() === mailHost.trim().toLowerCase();
                    return (
                      <tr key={acct.id}>
                        <th scope="row">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Link to={`/accounts/${acct.id}`}>{name}</Link>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-[300px] break-all">
                              {name} · {custom ? '自建域名' : 'iCloud'}
                              {relayBound && ' · 已绑定转发'}
                              {acct.last_synced_at && ` · 最近同步 ${formatShortTime(acct.last_synced_at)}`}
                            </TooltipContent>
                          </Tooltip>
                        </th>
                        <td>
                          <span className="r51-quantity">
                            <span className="r51-meter" aria-hidden="true">
                              <span style={{ width: `${(acct.alias_count / peakCount) * 100}%` }} />
                            </span>
                            {acct.alias_count}
                          </span>
                        </td>
                        <td><span className="r51-state" data-tone={status.tone}>{status.label}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {sortedAccounts.length > ACCOUNT_LIMIT && (
                <div className="r51-more">
                  已显示前 {ACCOUNT_LIMIT} 个主号，共 {sortedAccounts.length} 个
                  <Link to="/accounts">查看全部 <ArrowUpRight size={14} /></Link>
                </div>
              )}
            </>
          )}
        </section>

        <section className="r51-card r51-panel r51-domains">
          <div className="r51-heading">
            <h2 id="r51-listeners" title={mailHost ? `MX: ${mailHost}` : undefined}>域名 IDLE 监听</h2>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="接入域名"
              onClick={() => setOnboardOpen(true)}
            >
              <Plus className="size-3.5" strokeWidth={1.7} /> 接入
            </Button>
          </div>
          {loading ? <TableLoading /> : domains === null ? (
            <p className="r51-empty">域名加载失败，请刷新重试</p>
          ) : activeDomains.length === 0 ? (
            <p className="r51-empty">暂无活跃自定义域名</p>
          ) : (
            <table aria-labelledby="r51-listeners">
              <thead>
                <tr><th>域名 / 中转邮箱</th><th>邮箱数量</th><th>通道状态</th></tr>
              </thead>
              <tbody>
                {activeDomains.map((d) => {
                  const account = d.accounts?.[0];
                  const connected = d.idle?.connected;
                  const address = (
                    <>
                      {d.domain}
                      {d.idle?.mailbox && <small>{d.idle.mailbox}</small>}
                    </>
                  );
                  const details = (
                    <>
                      {d.domain}
                      {d.idle?.mailbox && <div>{d.idle.mailbox}</div>}
                      {!connected && d.idle?.last_error && <div>{d.idle.last_error}</div>}
                    </>
                  );
                  return (
                    <tr key={d.domain}>
                      <th scope="row">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            {account?.account_id ? (
                              <Link to={`/accounts/${account.account_id}`}>{address}</Link>
                            ) : (
                              <span tabIndex={0}>{address}</span>
                            )}
                          </TooltipTrigger>
                          <TooltipContent className="max-w-[300px] break-all">{details}</TooltipContent>
                        </Tooltip>
                      </th>
                      <td>{account?.alias_count ?? '—'}</td>
                      <td>
                        <span className="r51-state" data-tone={connected == null ? 'muted' : connected ? 'ok' : 'err'}>
                          {connected == null ? '未知' : connected ? '监听中' : '异常'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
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
    </>
  );
}
