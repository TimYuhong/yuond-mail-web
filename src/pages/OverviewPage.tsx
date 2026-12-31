import { ListHoverPill } from '@/components/ListHoverPill';
import { modalLoaders } from '../lib/modalLoaders';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Globe, Loader2, Plus } from 'lucide-react';
import { YuondMark } from '@/components/YuondMark';
import { Button } from '@/components/ui/button';
import { ConsoleRefresh } from '@/components/ConsoleRefresh';
import { Skeleton } from '@/components/ui/skeleton';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import './overview-r51.css';
import { AccountMark } from '../components/AccountMark';
import { StatusDot } from '../components/MailBadges';
import { OverviewDistribution } from '../components/OverviewDistribution';
import { MailArtwork, type MailArt } from '../components/MailArtwork';
import { NotificationList } from '../components/MailNotificationPopover';
import { needsAttention, useTasks } from '../lib/tasks';
import { OverviewTrend } from '../components/OverviewTrend';
import { useUnreadSummary } from '../hooks/useUnreadSummary';
import { useAuthCore, useVaultUnread } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { useLazyModals } from '../hooks/useLazyModals';
import { api } from '../lib/api';
import { createMailRefresh } from '../lib/mailRefresh';
import { formatShortTime, formatUnreadCount, isCustomAccount } from '../lib/format';
import type { Account, ArrivalTrend, DomainEntry } from '../lib/types';


const LetterArtwork = memo(function LetterArtwork() {
  return (
    <svg className="yu-letter" viewBox="0 0 270 210" aria-hidden="true" fill="none" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="yu-interior" x1=".15" y1="0" x2=".45" y2="1">
          <stop stopColor="#ffe2c4" />
          <stop offset=".46" stopColor="#ef8f5b" />
          <stop offset="1" stopColor="#a94522" />
        </linearGradient>
        <linearGradient id="yu-paper" x1=".24" y1=".05" x2=".42" y2="1">
          <stop stopColor="#fffdf8" />
          <stop offset=".37" stopColor="#fffefb" />
          <stop offset=".71" stopColor="#f3e7d8" />
          <stop offset="1" stopColor="#dfc6aa" />
        </linearGradient>
        <linearGradient id="yu-stamp" x1=".23" y1="0" x2=".73" y2="1">
          <stop stopColor="#bfd2bd" />
          <stop offset=".56" stopColor="#7ea08a" />
          <stop offset="1" stopColor="#3c6654" />
        </linearGradient>
        <linearGradient id="yu-base" x1=".25" y1="0" x2=".55" y2="1">
          <stop stopColor="#ffbd88" />
          <stop offset=".58" stopColor="#ef7f4a" />
          <stop offset="1" stopColor="#bd4a21" />
        </linearGradient>
        <linearGradient id="yu-left" x1=".55" y1=".07" x2=".14" y2=".97">
          <stop stopColor="#ffe8d1" />
          <stop offset=".52" stopColor="#ffc595" />
          <stop offset="1" stopColor="#f19462" />
        </linearGradient>
        <linearGradient id="yu-right" x1=".74" y1=".2" x2=".17" y2=".86">
          <stop stopColor="#ffd0a6" />
          <stop offset=".48" stopColor="#f59c68" />
          <stop offset="1" stopColor="#cf5f32" />
        </linearGradient>
        <linearGradient id="yu-fold" x1=".2" y1="1" x2=".58" y2="0">
          <stop stopColor="#a03d1c" />
          <stop offset=".55" stopColor="#ba5227" />
          <stop offset="1" stopColor="#c86031" />
        </linearGradient>
        <linearGradient id="yu-rim" x2=".33" y2="1">
          <stop stopColor="#fff8ef" />
          <stop offset="1" stopColor="#ffd0ad" />
        </linearGradient>
        <linearGradient id="yu-ink">
          <stop stopColor="#4a3022" />
          <stop offset="1" stopColor="#7a5946" />
        </linearGradient>
        <filter id="yu-blur" x="-60%" y="-200%" width="220%" height="500%">
          <feGaussianBlur stdDeviation="6" />
        </filter>
        <filter id="yu-shadow" x="-50%" y="-45%" width="200%" height="215%">
          <feDropShadow dx="2" dy="8" stdDeviation="9" floodColor="#7a3418" floodOpacity=".16" />
          <feDropShadow dx="0" dy="2" stdDeviation="2" floodColor="#8f3b1b" floodOpacity=".13" />
        </filter>
        <filter id="yu-cast" x="-40%" y="-40%" width="180%" height="190%">
          <feDropShadow dx="-1" dy="3" stdDeviation="3" floodColor="#6b2b14" floodOpacity=".24" />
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
      <ellipse className="yu-shadow" cx="137" cy="187" rx="66" ry="6" fill="#7a381c" fillOpacity=".12" filter="url(#yu-blur)" />
      <g className="yu-hover">
        <g transform="rotate(-10 137 112)">
          <g filter="url(#yu-shadow)">
            <path d="M55 83Q55 79 59 76L126 27Q137 18 148 27L215 76Q219 79 219 83V158H55Z" fill="url(#yu-interior)" stroke="#f4ba8e" strokeWidth=".8" />
            <path d="M56 81L129 28Q137 21 145 28L217 80" stroke="#fff5e8" strokeOpacity=".75" strokeWidth="1.3" />
            <g className="yu-insert">
              <g transform="rotate(5 132 93)">
                <rect x="67" y="43" width="140" height="112" rx="8" fill="#f2ddc5" stroke="#e2c3a4" />
                <rect x="67" y="41" width="140" height="112" rx="8" fill="url(#yu-paper)" stroke="#ffffff" strokeWidth="1.4" />
                <g transform="translate(161 51)">
                  <g mask="url(#yu-tooth)">
                    <path d="M0 0H36V40H0Z" fill="url(#yu-stamp)" />
                    <path d="M4 4H32V36H4Z" stroke="#eef2e4" strokeWidth=".75" />
                    <circle cx="18" cy="20" r="10.5" fill="#f6f8ec" fillOpacity=".21" />
                    <path d="M8 16L26.6 11L17.5 29L16.8 21.4L8 16Z" fill="#f4f7e8" />
                    <path d="M16.8 21.4L26.6 11L12.5 19.7L13.6 24.5Z" fill="#cfe0c8" />
                  </g>
                </g>
                <g fill="url(#yu-ink)" transform="translate(80 57)">
                  <g transform="translate(0 -2)" color="#c14720">
                    <YuondMark size={20} />
                  </g>
                  <rect y="23" width="48" height="3" rx="1.5" opacity=".28" />
                  <rect y="30" width="34" height="3" rx="1.5" opacity=".23" />
                </g>
                <g transform="rotate(-9 157 84)" stroke="#636573" strokeWidth="1.15" opacity=".65" fill="none">
                  <circle cx="159" cy="83" r="12.5" />
                  <circle cx="159" cy="83" r="9.5" strokeDasharray="1.3 1.8" />
                  <path d="M153 79L159 85L165 79M159 85V90" strokeWidth="1.9" />
                  <path d="M171 78C181 70 188 83 199 76M172 82C182 74 189 87 200 80M172 86C182 78 189 91 200 84" strokeLinecap="round" />
                </g>
                <g fill="#b79b80">
                  <rect x="100" y="102" width="41" height="5" rx="2.5" />
                  <circle cx="148" cy="104.5" r="2.4" />
                  <circle cx="156" cy="104.5" r="2.4" />
                  <circle cx="164" cy="104.5" r="2.4" />
                </g>
              </g>
            </g>
            <use href="#yu-pocket" fill="url(#yu-base)" stroke="#ad4720" strokeWidth="1" />
            <g clipPath="url(#yu-cut)">
              <path d="M55 81L138 141L219 81V181H55Z" fill="url(#yu-fold)" />
              <path d="M55 178L123 125Q136 114 151 125L219 178" fill="none" stroke="#ffffff" opacity=".3" strokeWidth="1.3" />
              <path d="M53 77L131 130Q136 133 136 143V178H57Q53 178 53 170Z" fill="url(#yu-left)" />
              <path d="M224 76L142 132Q138 136 138 143V180H224Z" fill="url(#yu-right)" />
              <path d="M53 176L116 125L131 135Q135 137 135 143V178H54Z" fill="#fff0da" opacity=".24" />
              <path d="M221 176L159 123L145 133Q138 136 138 143V178H220Z" fill="#ffd9b8" opacity=".22" />
            </g>
            <path d="M55 81V165Q55 177 68 177H206Q218 177 218 165V81" stroke="url(#yu-rim)" strokeOpacity=".72" strokeWidth="1.25" />
            <path d="M56 81L128 130Q137 136 146 130L218 81" stroke="#8a3518" strokeOpacity=".38" strokeWidth="5" filter="url(#yu-cast)" />
            <path d="M55.2 80.3L128 128Q137 134 146 128L218.8 80.3L215 88L146 136Q140 140 140 148V178H134V148Q134 140 128 136L59 88Z" fill="url(#yu-rim)" />
            <path d="M55 81L128 130Q137 136 146 130L219 81" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
          </g>
        </g>
      </g>
    </svg>
  );
});

function UnreadMailCount({ count }: { count: number }) {
  return <span title={`${count} 封未读`}>{formatUnreadCount(count)}</span>;
}

function MetricCard({
  to, title, icon, value, children, alert,
}: {
  to?: string;
  title: string;
  icon: MailArt;
  value: ReactNode;
  children: ReactNode;
  alert?: 'unread' | 'error';
}) {
  const content = (
    <>
      <span className="r51-label">
        <MailArtwork kind={icon} />
        {title}
      </span>
      <span className="r51-value">
        <strong>{value}</strong>
        <small>{children}</small>
      </span>
    </>
  );
  return to ? (
    <Link to={to} className="r51-card r51-metric console-lift" data-art={icon} data-alert={alert}>{content}</Link>
  ) : (
    <div className="r51-card r51-metric console-lift" data-art={icon} data-alert={alert}>{content}</div>
  );
}

function MetricCardSkeleton() {
  return (
    <div className="r51-card r51-metric" aria-hidden="true">
      <div className="r51-label">
        <Skeleton className="h-6 w-2/3" />
        <span className="mail-art" />
      </div>
      <div className="r51-value"><strong><span className="block w-16 animate-pulse rounded-md bg-accent" data-slot="skeleton" /></strong></div>
    </div>
  );
}

function TableLoading() {
  return (
    <div className="space-y-3 p-3" aria-hidden="true">
      {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-11 w-full" />)}
    </div>
  );
}



function useArrivalTrend() {
  const { subscribeMail } = useAuthCore();
  const [data, setData] = useState<ArrivalTrend | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const pending = useRef(false);
  const debounce = useRef<number | undefined>(undefined);

  const nextAutomatic = useRef(0);
  const reload = useCallback(async function fetchTrend(automatic = false): Promise<void> {
    if (document.hidden) return;
    window.clearTimeout(debounce.current);
    debounce.current = undefined;
    if (automatic && request.current) {
      pending.current = true;
      return;
    }
    // Each snapshot aggregates up to seven days. Preserve the leading 500ms
    // refresh, then cap the sustained rate without adding a polling timer.
    const now = performance.now();
    if (automatic && now < nextAutomatic.current) {
      debounce.current = window.setTimeout(() => void fetchTrend(true), Math.ceil(nextAutomatic.current - now));
      return;
    }
    if (automatic) nextAutomatic.current = now + 3_000;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!automatic) {
      setLoading(true);
      setError(null);
    }
    pending.current = false;
    try {
      const result = await api.getArrivalTrend(controller.signal);
      if (controller.signal.aborted) return;
      setData(result);
      setError(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      const message = err instanceof Error ? err.message.trim() : '';
      setError(
        message && message !== '收件趋势加载失败'
          ? message
          : '趋势接口暂未响应，请稍后重试'
      );
    }
    request.current = null;
    setLoading(false);
    if (pending.current && !document.hidden) void fetchTrend(true);
  }, []);

  useEffect(() => {
    let boundary: number | undefined;
    const schedule = () => {
      if (document.hidden || debounce.current !== undefined || (request.current && pending.current)) return;
      debounce.current = window.setTimeout(() => void reload(true), 500);
    };
    const scheduleHour = () => {
      // 北京时间的小时边界与 Unix 整小时对齐，包括午夜。
      const hour = 3_600_000;
      boundary = window.setTimeout(() => {
        schedule();
        scheduleHour();
      }, hour - Date.now() % hour);
    };
    const onVisibility = () => {
      window.clearTimeout(boundary);
      if (document.hidden) {
        window.clearTimeout(debounce.current);
        debounce.current = undefined;
        request.current?.abort();
        request.current = null;
        setLoading(false);
      } else {
        schedule();
        scheduleHour();
      }
    };
    const unsubscribe = subscribeMail((_, source) => {
      if (source !== 'poll') schedule();
    });
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) {
      void reload();
      scheduleHour();
    }
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearTimeout(debounce.current);
      debounce.current = undefined;
      window.clearTimeout(boundary);
      request.current?.abort();
      request.current = null;
    };
  }, [reload, subscribeMail]);

  const onRetry = useCallback(() => {
    void reload();
  }, [reload]);

  return { data, loading, error, onRetry };
}

export function OverviewPage() {
  const reducedMotion = usePrefersReducedMotion();
  const { sseConnected, refreshUnread, refreshVaultUnread, hideDetails } = useAuthCore();
  const tasks = useTasks();
  const attention = tasks.filter(needsAttention);
  const running = tasks.filter((task) => task.state === 'running');
  const activeTask = attention[0] ?? running[0];
  const unread = useUnreadSummary();
  const vaultUnread = useVaultUnread();
  const vaultTotal = vaultUnread?.totalVaultCount ?? null;
  const hasExternal = unread.mails > 0;
  const hasVault = vaultUnread !== null && vaultUnread.mails > 0;
  const trend = useArrivalTrend();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [domains, setDomains] = useState<DomainEntry[] | null>(null);
  const [mailHost, setMailHost] = useState('');
  const [externalTotal, setExternalTotal] = useState<number | null>(null);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [externalError, setExternalError] = useState<string | null>(null);
  const [domainsError, setDomainsError] = useState<string | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);
  const [accountsLoad, setAccountsLoad] = useState<'initial' | 'refreshing' | 'idle'>('initial');
  const [externalLoad, setExternalLoad] = useState<'initial' | 'refreshing' | 'idle'>('initial');
  const [domainsLoad, setDomainsLoad] = useState<'initial' | 'refreshing' | 'idle'>('initial');
  const [unreadRefreshing, setUnreadRefreshing] = useState(false);

  const accountsInitial = accountsLoad === 'initial';
  const externalInitial = externalLoad === 'initial';
  const domainsInitial = domainsLoad === 'initial';
  const vaultInitial = vaultUnread === null && (externalInitial || accountsInitial || domainsInitial);
  const distInitialLoading = externalInitial || accountsInitial || vaultInitial;
  const loading =
    accountsLoad !== 'idle' ||
    externalLoad !== 'idle' ||
    domainsLoad !== 'idle' ||
    unreadRefreshing;

  const modals = useLazyModals(modalLoaders);

  const overviewRequest = useRef<AbortController | null>(null);
  const countVersion = useRef(0);
  const loadExternalTotal = useCallback(async (signal: AbortSignal) => {
    const version = ++countVersion.current;
    try {
      const result = await api.listAliases({ limit: 1, offset: 0, signal, requireTotal: true });
      if (signal.aborted || version !== countVersion.current) return false;
      setExternalTotal(result.pagination.total);
      setExternalError(null);
      return true;
    } catch (err) {
      if (!signal.aborted && version === countVersion.current) {
        setExternalError(err instanceof Error ? err.message : '加载邮箱总数失败');
      }
      return false;
    } finally {
      if (!signal.aborted && version === countVersion.current) setExternalLoad('idle');
    }
  }, []);

  const loadOverview = useCallback(async (mode: 'initial' | 'refresh' | 'silent' = 'refresh') => {
    const silent = mode === 'silent';
    if (mode === 'refresh') {
      api.invalidateDirectory();
    }
    overviewRequest.current?.abort();
    const controller = new AbortController();
    overviewRequest.current = controller;
    const { signal } = controller;
    if (!silent) {
      setAccountsLoad((state) => (state === 'initial' ? state : 'refreshing'));
      setExternalLoad((state) => (state === 'initial' ? state : 'refreshing'));
      setDomainsLoad((state) => (state === 'initial' ? state : 'refreshing'));
    }
    setUnreadRefreshing(mode === 'refresh');

    let hadError = false;
    const accountsTask = api.listAccounts(signal).then(
      (accts) => {
        if (signal.aborted) return;
        setAccounts(accts);
        setAccountsError(null);
        setAccountsLoad('idle');
      },
      (err) => {
        if (signal.aborted) return;
        hadError = true;
        setAccountsError(err instanceof Error ? err.message : '加载主号失败');
        setAccountsLoad('idle');
      }
    );

    const externalTask = loadExternalTotal(signal).then(ok => { if (!ok) hadError = true; });

    const domainsTask = api.listDomains(signal).then(
      (domRes) => {
        if (signal.aborted) return;
        if (!Array.isArray(domRes.domains)) {
          hadError = true;
          setDomainsError('域名数据异常');
        } else {
          setDomains(domRes.domains);
          setMailHost(domRes.mail_host || '');
          setDomainsError(null);
        }
        setDomainsLoad('idle');
      },
      (err) => {
        if (signal.aborted) return;
        hadError = true;
        setDomainsError(err instanceof Error ? err.message : '加载域名失败');
        setDomainsLoad('idle');
      }
    );

    const unreadTask =
      mode === 'refresh'
        ? Promise.all([refreshUnread(), refreshVaultUnread()])
            .catch(() => null)
            .finally(() => {
              if (!signal.aborted) setUnreadRefreshing(false);
            })
        : null;

    await Promise.all([accountsTask, externalTask, domainsTask, unreadTask]);
    if (signal.aborted) return;
    if (!hadError) {
      setLastSuccessAt(Date.now());
    }
  }, [loadExternalTotal, refreshUnread, refreshVaultUnread]);

  useEffect(() => {
    void loadOverview('initial');
    // Vault SSE already refreshes the private count. Reconcile its external
    // counterpart without invalidating the account and domain directories.
    const scope = createMailRefresh(async () => {
      const signal = overviewRequest.current?.signal;
      if (signal && !signal.aborted) await loadExternalTotal(signal);
    });
    window.addEventListener('yuond:mail-scope', scope.schedule);
    return () => {
      window.removeEventListener('yuond:mail-scope', scope.schedule);
      scope.dispose();
      overviewRequest.current?.abort();
    };
  }, [loadOverview, loadExternalTotal]);

  const activeDomains = useMemo(
    () => (domains ?? [])
      .filter((d) => d.accounts?.length || d.idle?.connected)
      .sort((a, b) => (b.accounts?.[0]?.alias_count ?? 0) - (a.accounts?.[0]?.alias_count ?? 0)),
    [domains]
  );
  const connectedCount = activeDomains.filter((d) => d.idle?.connected).length;
  const unknownCount = activeDomains.filter((d) => d.idle?.connected == null).length;
  const { customCount, sourceTotals, accountHealth } = useMemo(() => {
    let customCount = 0;
    let customAliases = 0;
    let cloudAliases = 0;
    let unknownSource = false;
    let errorCount = 0;
    let pendingCount = 0;
    for (const account of accounts) {
      const custom = isCustomAccount(account);
      if (custom) customCount++;
      const count = account.alias_count;
      if (count === null) unknownSource = true;
      else if (custom) customAliases += count;
      else cloudAliases += count;
      if (account.enabled) {
        if (account.last_sync_status === 'error') errorCount++;
        else if (account.last_sync_status !== 'ok') pendingCount++;
      }
    }
    return {
      customCount,
      sourceTotals: { custom: customAliases, cloud: cloudAliases, unknown: unknownSource },
      accountHealth: { errorCount, pendingCount },
    };
  }, [accounts]);

  const sourceUnavailable = accountsInitial || accountsError !== null || sourceTotals.unknown;
  const sourceUnknown =
    accountsInitial || sourceTotals.unknown || (Boolean(accountsError) && accounts.length === 0);

  const distExternal = externalInitial || externalError !== null ? null : externalTotal;
  const distCloud = sourceUnavailable ? null : sourceTotals.cloud;
  const distCustom = sourceUnavailable ? null : sourceTotals.custom;
  const distPurposeTotal =
    distExternal !== null && vaultTotal !== null ? distExternal + vaultTotal : null;
  const distSourceTotal =
    distCloud !== null && distCustom !== null ? distCloud + distCustom : null;
  const distUnifiedTotal =
    distPurposeTotal !== null && distSourceTotal !== null && distPurposeTotal === distSourceTotal
      ? distPurposeTotal
      : null;
  const distIncomplete = !distInitialLoading && distUnifiedTotal === null;
  const distAnyMissing =
    distExternal === null || vaultTotal === null || distCloud === null || distCustom === null;

  const hasOverviewError = Boolean(accountsError || externalError || domainsError);
  const channelsLoadedHealthy =
    !accountsInitial &&
    !domainsInitial &&
    domains !== null &&
    !domainsError &&
    !accountsError &&
    accountHealth.errorCount === 0 &&
    unknownCount === 0 &&
    connectedCount === activeDomains.length;
  const hasStaleOverviewError = Boolean(
    (accountsError && accounts.length > 0) ||
    (externalError && externalTotal !== null) ||
    (domainsError && domains !== null)
  );
  const lastSuccessSuffix =
    hasStaleOverviewError && lastSuccessAt
      ? `（当前显示 ${formatShortTime(new Date(lastSuccessAt).toISOString())} 数据）`
      : '';

  const topNotice = useMemo<{
    tone: 'warn' | 'err';
    message: string;
    actionLabel: string;
    retryTrend: boolean;
  } | null>(() => {
    if (!hasOverviewError) return null;

    if (externalError && !accountsError && !domainsError) {
      const restText =
        accountsInitial || domainsInitial
          ? '其余概览数据加载中'
          : channelsLoadedHealthy
            ? '其余通道状态正常'
            : '主号与域名状态已加载';
      return {
        tone: 'warn',
        message: `${trend.error ? '统计摘要与收件趋势读取失败' : '统计摘要读取失败'}，${restText}${lastSuccessSuffix}`,
        actionLabel: '重试统计',
        retryTrend: Boolean(trend.error),
      };
    }

    if (domainsError && !accountsError && !externalError) {
      const restText =
        accountsInitial || externalInitial ? '其余概览数据加载中' : '其余概览数据已加载';
      return {
        tone: 'err',
        message: `域名监听状态读取失败，${restText}${lastSuccessSuffix}`,
        actionLabel: '重试域名',
        retryTrend: Boolean(trend.error),
      };
    }

    if (accountsError && !domainsError && !externalError) {
      const restText =
        domainsInitial || externalInitial ? '其余概览数据加载中' : '其余通道状态已加载';
      return {
        tone: 'err',
        message: `主号列表读取失败，${restText}${lastSuccessSuffix}`,
        actionLabel: '重试主号',
        retryTrend: Boolean(trend.error),
      };
    }

    if (accountsError && externalError && domainsError) {
      return {
        tone: 'err',
        message: `总览数据读取失败，请检查网络连接后重试${lastSuccessSuffix}`,
        actionLabel: '重试总览',
        retryTrend: Boolean(trend.error),
      };
    }

    const failedParts = [
      accountsError ? '主号' : '',
      externalError ? '统计摘要' : '',
      domainsError ? '域名状态' : '',
      trend.error ? '收件趋势' : '',
    ].filter(Boolean);

    return {
      tone: 'err',
      message: `${failedParts.join('、')}读取失败${lastSuccessSuffix}`,
      actionLabel: domainsError ? '重试总览' : '重试统计',
      retryTrend: Boolean(trend.error),
    };
  }, [
    accountsError,
    accountsInitial,
    channelsLoadedHealthy,
    domainsError,
    domainsInitial,
    externalError,
    externalInitial,
    hasOverviewError,
    lastSuccessSuffix,
    trend.error,
  ]);

  const handleRetryOverview = useCallback(() => {
    void loadOverview();
    if (trend.error) trend.onRetry();
  }, [loadOverview, trend.error, trend.onRetry]);

  const trendErrorForCard =
    trend.error && topNotice !== null
      ? trend.data !== null
        ? '暂未拉取到最新数据'
        : '收件趋势暂时无法加载，请重试。'
      : trend.error;

  const distGuidance = useMemo<{
    text: string;
    actionLabel: string;
    onAction: () => void;
    linkTo?: string;
    linkLabel?: string;
  } | null>(() => {
    if (!distIncomplete) return null;
    if (externalError !== null && !sourceUnavailable) {
      return {
        text: '外部邮箱统计暂缺，可切换上方“按来源”先查看已加载分组',
        actionLabel: '重试统计',
        onAction: handleRetryOverview,
        linkTo: '/aliases',
        linkLabel: '查看邮箱',
      };
    }
    if (accountsError !== null || sourceTotals.unknown) {
      return {
        text: '主号来源计数暂未完整，可重试或前往主号管理核对同步状态',
        actionLabel: '重试统计',
        onAction: handleRetryOverview,
        linkTo: '/accounts',
        linkLabel: '主号管理',
      };
    }
    if (vaultTotal === null) {
      return {
        text: '自用收藏计数暂未同步，其余分组仍可切换查看',
        actionLabel: '刷新自用',
        onAction: () => {
          void refreshVaultUnread();
        },
        linkTo: '/vault',
        linkLabel: '自用收藏',
      };
    }
    if (!distAnyMissing) {
      return {
        text: '用途与来源统计存在同步差值，刷新后将自动重新核对',
        actionLabel: '刷新核对',
        onAction: handleRetryOverview,
      };
    }
    return {
      text: '统计数据尚未完整返回，可重新拉取核对',
      actionLabel: '重试统计',
      onAction: handleRetryOverview,
    };
  }, [
    accountsError,
    distAnyMissing,
    distIncomplete,
    externalError,
    handleRetryOverview,
    refreshVaultUnread,
    sourceTotals.unknown,
    sourceUnavailable,
    vaultTotal,
  ]);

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
            <ConsoleRefresh
              label="刷新总览"
              busy={loading}
              variant="ghost"
              size="sm"
              className="r51-action"
              onClick={() => {
                void loadOverview();
                trend.onRetry();
              }}
            />
            <Button
              type="button"
              size="sm"
              className="r51-action max-sm:w-8 max-sm:px-0"
              {...modals.preload('alias')}
              onClick={() => void modals.open('alias', 'topbar-alias')}
              aria-busy={modals.slowTrigger === 'topbar-alias' || undefined}
              aria-disabled={
                modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-alias'
                  ? true
                  : undefined
              }
              aria-label="新建隐私邮箱"
            >
              {modals.slowTrigger === 'topbar-alias' ? (
                <Loader2
                  className={`size-3.5 ${!reducedMotion ? 'animate-spin' : ''}`}
                  strokeWidth={1.7}
                />
              ) : (
                <Plus className="size-3.5" strokeWidth={1.7} />
              )}
              <span className="hidden sm:inline">
                {modals.slowTrigger === 'topbar-alias' ? '加载中…' : '新建邮箱'}
              </span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="r51-action max-sm:w-8 max-sm:px-0"
              {...modals.preload('onboard')}
              onClick={() => void modals.open('onboard', 'topbar-onboard')}
              aria-busy={modals.slowTrigger === 'topbar-onboard' || undefined}
              aria-disabled={
                modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-onboard'
                  ? true
                  : undefined
              }
              aria-label="接入新域名"
            >
              {modals.slowTrigger === 'topbar-onboard' ? (
                <Loader2
                  className={`size-3.5 ${!reducedMotion ? 'animate-spin' : ''}`}
                  strokeWidth={1.7}
                />
              ) : (
                <Globe className="size-3.5" strokeWidth={1.7} />
              )}
              <span className="hidden sm:inline">
                {modals.slowTrigger === 'topbar-onboard' ? '加载中…' : '接入新域名'}
              </span>
            </Button>
          </>
        }
      />

      <div className="r51-overview" data-reduced-motion={reducedMotion} aria-busy={loading}>
        {modals.slowTrigger && (
          <span role="status" className="sr-only">
            正在加载弹窗…
          </span>
        )}
        {topNotice && (
          <div className="r51-notice" data-tone={topNotice.tone} role="status">
            <span className="r51-notice-text">{topNotice.message}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleRetryOverview}
              disabled={loading || (topNotice.retryTrend && trend.loading)}
            >
              {topNotice.actionLabel}
            </Button>
          </div>
        )}

        <div className="r51-summary">
          {externalInitial ? (
            <div className="r51-card r51-hero" aria-hidden="true">
              <Skeleton className="r51-label w-36" />
              <Skeleton className="r51-total w-32" />
              <Skeleton className="r51-sub w-3/4" />
              <div className="r51-breakdown">
                <Skeleton className="r51-breakdown-label w-24" />
                <Skeleton className="r51-track w-full" />
                <Skeleton className="r51-legend w-3/4" />
              </div>
            </div>
          ) : (
            <Link className="r51-card r51-hero console-lift" to="/aliases">
              <span className="r51-label">
                外部邮箱 <ArrowUpRight size={15} strokeWidth={1.7} aria-hidden="true" />
                <span className="sr-only">进入外部邮箱</span>
              </span>
              <strong
                className="r51-total"
                data-long={String(externalTotal ?? '').length > 4}
                data-empty={externalTotal === null || undefined}
              >
                {externalTotal ?? '—'}
              </strong>
              <span className="r51-sub">
                {externalTotal === null ? (
                  <>
                    <span>{externalError ? '外部统计暂未返回' : '暂无数据'}</span>
                    {vaultTotal !== null && <span>自用 {vaultTotal} 个</span>}
                    {!accountsInitial && (!accountsError || accounts.length > 0) && (
                      <span>{accounts.length} 个主号</span>
                    )}
                  </>
                ) : (
                  <>
                    <span>
                      {vaultTotal !== null
                        ? `共 ${externalTotal + vaultTotal} 个地址`
                        : `外部共 ${externalTotal} 个地址`}
                    </span>
                    <span>
                      {vaultTotal !== null
                        ? `自用 ${vaultTotal} 个`
                        : vaultInitial
                          ? '自用加载中'
                          : '自用数量未知'}
                    </span>
                    <span>
                      {accountsInitial
                        ? '主号加载中'
                        : accountsError && accounts.length === 0
                          ? '主号数量未知'
                          : `${accounts.length} 个主号`}
                    </span>
                  </>
                )}
              </span>
              <LetterArtwork />
              {externalTotal !== null && (
                <span className="r51-breakdown">
                  <span className="r51-breakdown-label">全部地址按来源{!sourceUnknown && ` · ${sourceTotals.cloud + sourceTotals.custom} 个`}</span>
                  <span className="r51-track" aria-hidden="true">
                    {!sourceUnknown && sourceTotals.cloud + sourceTotals.custom > 0 && (
                      <>
                        {sourceTotals.cloud > 0 && (
                          <span style={{ flex: sourceTotals.cloud, backgroundColor: '#93b6e8' }} />
                        )}
                        {sourceTotals.custom > 0 && (
                          <span style={{ flex: sourceTotals.custom, backgroundColor: '#93c9bf' }} />
                        )}
                      </>
                    )}
                  </span>
                  <span className="r51-legend">
                    <span>
                      <i aria-hidden="true" style={{ backgroundColor: '#93b6e8' }} />
                      iCloud 隐私 <b>{sourceUnknown ? '—' : sourceTotals.cloud}</b>
                    </span>
                    <span>
                      <i aria-hidden="true" style={{ backgroundColor: '#93c9bf' }} />
                      自建域名 <b>{sourceUnknown ? '—' : sourceTotals.custom}</b>
                    </span>
                  </span>
                </span>
              )}
            </Link>
          )}

          <div className="r51-metrics">
            {vaultInitial ? (
              <MetricCardSkeleton />
            ) : (
              <MetricCard
                title="未读邮件"
                alert={hasExternal || hasVault ? 'unread' : undefined}
                value={vaultUnread ? <UnreadMailCount count={unread.mails + vaultUnread.mails} /> : '—'}
                icon="unread"
              >
                <span className="sr-only">
                  {vaultUnread ? `${unread.mailboxes + vaultUnread.mailboxes} 个邮箱有未读邮件` : '自用未读未知，暂无合计'}
                </span>
                <span className="r51-unread-split">
                  <Link
                    to="/aliases?filter=unread"
                    aria-label={`查看外部 ${unread.mails} 封未读邮件`}
                  >
                    <span>外部 <b><UnreadMailCount count={unread.mails} /></b></span>
                  </Link>
                  <Link
                    to="/vault?unread=1"
                    aria-label={
                      vaultUnread
                        ? `查看自用 ${vaultUnread.mails} 封未读邮件`
                        : '查看自用未读邮件，数量未知'
                    }
                  >
                    <span>自用 <b>{vaultUnread ? <UnreadMailCount count={vaultUnread.mails} /> : '—'}</b></span>
                  </Link>
                </span>
              </MetricCard>
            )}
            {domainsInitial ? (
              <MetricCardSkeleton />
            ) : (
              <MetricCard
                to="/settings"
                title="域名 IDLE 监听"
                alert={domainsError ? 'error' : undefined}
                value={domains === null ? '—' : (
                  <>{connectedCount}<span className="r51-ratio"> / {activeDomains.length}</span></>
                )}
                icon="tray"
              >
                {domains === null ? (domainsError ? '暂未获取' : '暂无数据') : activeDomains.length === 0 ? '待接入' : (
                  <>
                    <span>
                      {unknownCount > 0
                        ? `${unknownCount} 个待确认`
                        : connectedCount === activeDomains.length
                          ? '在线'
                          : `${activeDomains.length - connectedCount} 个未连接`}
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
            )}
            {accountsInitial ? (
              <MetricCardSkeleton />
            ) : (
              <MetricCard
                to="/accounts"
                title="已配置主号"
                alert={accountHealth.errorCount > 0 || (Boolean(accountsError) && accounts.length === 0) ? 'error' : undefined}
                value={accountsError && accounts.length === 0 ? '—' : accounts.length}
                icon="stack"
              >
                {accountsError && accounts.length === 0 ? '暂未获取' : accounts.length === 0 ? '暂未配置' : (
                  <>
                    {customCount} 自建 + {accounts.length - customCount} iCloud
                    {accountHealth.errorCount > 0
                      ? ` · ${accountHealth.errorCount} 个同步异常`
                      : accountHealth.pendingCount > 0
                        ? ` · ${accountHealth.pendingCount} 个待同步`
                        : ''}
                  </>
                )}
              </MetricCard>
            )}
            {vaultInitial ? (
              <MetricCardSkeleton />
            ) : (
              <MetricCard
                to="/vault"
                title="自用收藏"
                value={vaultTotal ?? '—'}
                icon="star"
              >
                {vaultTotal === null ? '数量未知' : '个邮箱'} · {vaultUnread ? <><UnreadMailCount count={vaultUnread.mails} /> 封未读</> : '未读未知'}
              </MetricCard>
            )}
          </div>
        </div>

        {activeTask && (
          <div className="r51-notice" data-tone={attention.length ? 'warn' : 'running'}>
            <span className="r51-notice-text">
              {attention.length ? `${attention.length} 项任务需处理` : `${running.length} 项任务进行中`}
              {' · '}{activeTask.title}
            </span>
            <Button variant="outline" size="sm" asChild>
              <Link to={attention.length ? '/tasks?filter=attention' : '/tasks?filter=running'}>
                {attention.length ? '查看需处理任务' : '查看进行中任务'}
              </Link>
            </Button>
          </div>
        )}
        <div className="r51-charts">
          <OverviewTrend
            data={trend.data}
            loading={trend.loading}
            error={trendErrorForCard}
            onRetry={trend.onRetry}
          />
          <div className="r51-dist-slot console-lift" data-incomplete={distIncomplete || undefined}>
            <OverviewDistribution
              external={distInitialLoading ? null : distExternal}
              vault={distInitialLoading ? null : vaultTotal}
              cloud={distInitialLoading ? null : distCloud}
              custom={distInitialLoading ? null : distCustom}
              loading={distInitialLoading}
            />
            {distGuidance && (
              <div className="r51-dist-guide">
                <p className="r51-dist-guide-text">{distGuidance.text}</p>
                <div className="r51-dist-guide-actions">
                  <button
                    type="button"
                    className="r51-dist-guide-btn"
                    onClick={distGuidance.onAction}
                    disabled={loading}
                  >
                    {distGuidance.actionLabel}
                  </button>
                  {distGuidance.linkTo && distGuidance.linkLabel && (
                    <Link to={distGuidance.linkTo} className="r51-dist-guide-link">
                      {distGuidance.linkLabel}
                    </Link>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        <section className="r51-card r51-panel console-lift r51-recent" aria-labelledby="recent-mail-title">
          <div className="r51-heading">
            <h2 id="recent-mail-title">最近来信</h2>
            {hideDetails && <span className="text-xs text-[var(--op-text-3)]">已隐藏详情</span>}
            <Button asChild variant="ghost" size="xs" className="ml-auto">
              <Link to="/inbox">打开收件箱<ArrowUpRight className="size-3.5" /></Link>
            </Button>
          </div>
          <NotificationList limit={5} />
        </section>

        <section className="r51-card r51-panel console-lift r51-domains">
          <div className="r51-heading">
            <h2 id="r51-listeners" title={mailHost ? `MX: ${mailHost}` : undefined}>域名 IDLE 监听</h2>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                {...modals.preload('account')}
                onClick={() => void modals.open('account', 'panel-account')}
                aria-busy={modals.slowTrigger === 'panel-account' || undefined}
                aria-disabled={
                  modals.slowTrigger !== null && modals.slowTrigger !== 'panel-account'
                    ? true
                    : undefined
                }
              >
                {modals.slowTrigger === 'panel-account' ? (
                  <Loader2
                    className={`size-3.5 ${!reducedMotion ? 'animate-spin' : ''}`}
                    strokeWidth={1.7}
                  />
                ) : (
                  <Plus className="size-3.5 max-sm:hidden" strokeWidth={1.7} />
                )}{' '}
                {modals.slowTrigger === 'panel-account' ? '加载中…' : '连接已有邮箱'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="接入新域名"
                {...modals.preload('onboard')}
                onClick={() => void modals.open('onboard', 'panel-onboard')}
                aria-busy={modals.slowTrigger === 'panel-onboard' || undefined}
                aria-disabled={
                  modals.slowTrigger !== null && modals.slowTrigger !== 'panel-onboard'
                    ? true
                    : undefined
                }
              >
                {modals.slowTrigger === 'panel-onboard' ? (
                  <Loader2
                    className={`size-3.5 ${!reducedMotion ? 'animate-spin' : ''}`}
                    strokeWidth={1.7}
                  />
                ) : (
                  <Plus className="size-3.5 max-sm:hidden" strokeWidth={1.7} />
                )}{' '}
                {modals.slowTrigger === 'panel-onboard' ? '加载中…' : '接入'}
              </Button>
            </div>
          </div>
          {domainsInitial ? <TableLoading /> : domainsError && domains === null ? (
            <div className="r51-empty">
              <p>域名监听状态暂未获取</p>
              <Button type="button" variant="outline" size="sm" onClick={() => loadOverview()}>
                重试域名状态
              </Button>
            </div>
          ) : activeDomains.length === 0 ? (
            <p className="r51-empty">暂无活跃自定义域名</p>
          ) : (
            <div
              className="r51-domain-scroll overflow-auto"
              role="region"
              aria-label="域名监听列表"
              tabIndex={0}
            >
              <ListHoverPill selector="tbody tr" />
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
                        <AccountMark name={d.domain} custom size="sm" />
                        <span className="r51-domain-text">
                          <span className="r51-domain-name">{d.domain}</span>
                          {d.idle?.mailbox && <small>{d.idle.mailbox}</small>}
                        </span>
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
                      <tr key={d.domain} className="account-surface">
                        <th scope="row">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              {account?.account_id ? (
                                <Link className="r51-domain-link" to={`/accounts/${account.account_id}`}>
                                  {address}
                                </Link>
                              ) : (
                                <span className="r51-domain-link" tabIndex={0}>
                                  {address}
                                </span>
                              )}
                            </TooltipTrigger>
                            <TooltipContent className="max-w-[300px] break-all">{details}</TooltipContent>
                          </Tooltip>
                        </th>
                        <td>{account?.alias_count ?? '—'}</td>
                        <td>
                          <span className="r51-state" data-tone={connected == null ? 'muted' : connected ? 'ok' : 'err'}>
                            {connected == null ? '待确认' : connected ? '监听中' : '异常'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {modals.loaded.onboard && (
        <modals.loaded.onboard
          open={modals.openKey === 'onboard'}
          mailHost={mailHost}
          onOpenChange={(open) => modals.onOpenChange('onboard', open)}
          onSuccess={() => loadOverview('silent')}
        />
      )}
      {modals.loaded.account && (
        <modals.loaded.account
          open={modals.openKey === 'account'}
          defaultMailHost={mailHost}
          onOpenChange={(open) => modals.onOpenChange('account', open)}
          onSuccess={() => loadOverview('silent')}
        />
      )}
      {modals.loaded.alias && (
        <modals.loaded.alias
          open={modals.openKey === 'alias'}
          accounts={accounts}
          onOpenChange={(open) => modals.onOpenChange('alias', open)}
          onSuccess={() => loadOverview('silent')}
        />
      )}
    </>
  );
}
