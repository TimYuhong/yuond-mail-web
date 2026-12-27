import { SlidingSegments } from '@/components/SlidingSegments';
import React, { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BellRing, ExternalLink, Globe, KeyRound, Loader2, LogOut, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { StatusDot, type StatusDotTone } from '../components/MailBadges';
import { PerformancePanel } from '../components/PerformancePanel';
import { useAuthCore } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import { detectAdminBase, maskAdminPrefix } from '../lib/runtime';
import type { DomainEntry } from '../lib/types';
import './console-layout.css';

type SettingsTab = 'status' | 'perf' | 'security';

const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: 'status', label: '系统状态' },
  { id: 'perf', label: '性能监控' },
  { id: 'security', label: '安全设置' },
];

function parseTabParam(raw: string | null): SettingsTab {
  if (raw === 'perf' || raw === 'security') return raw;
  return 'status';
}

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    session,
    sseConnected,
    desktopNotifyEnabled,
    desktopNotifyPermission,
    setDesktopNotifyEnabled,
    sendTestDesktopNotification,
    logout,
    refreshSession,
  } = useAuthCore();

  const initialTab = parseTabParam(searchParams.get('tab'));
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [perfMounted, setPerfMounted] = useState<boolean>(initialTab === 'perf');
  const [perfRefreshNonce, setPerfRefreshNonce] = useState(0);

  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [mailHost, setMailHost] = useState('');
  const [domainsStatus, setDomainsStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [domainsError, setDomainsError] = useState<string | null>(null);
  const [domainsUpdatedAt, setDomainsUpdatedAt] = useState<string | null>(null);
  const [domainsLoading, setDomainsLoading] = useState(false);
  const [checkingConn, setCheckingConn] = useState(false);
  const domainSeqRef = useRef(0);
  const checkingConnRef = useRef(false);
  const sessionRefreshRef = useRef(false);

  const [currPwd, setCurrPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [savingPwd, setSavingPwd] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [pwdInvalidField, setPwdInvalidField] = useState<'curr' | 'new' | 'confirm' | null>(null);

  const desktopTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const mobileTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const newPwdBytes = useMemo(() => new TextEncoder().encode(newPwd).length, [newPwd]);
  const newPwdBytesValid = newPwdBytes >= 12 && newPwdBytes <= 72;
  const pwdMatched = Boolean(newPwd) && newPwd === confirmPwd;

  // Keep local state in sync with URL ?tab= changes (e.g. browser back/forward)
  useEffect(() => {
    const fromUrl = parseTabParam(searchParams.get('tab'));
    setActiveTab(fromUrl);
    if (fromUrl === 'perf') setPerfMounted(true);
  }, [searchParams]);

  const loadDomains = useCallback(async (): Promise<'ok' | 'error' | 'stale'> => {
    const seq = ++domainSeqRef.current;
    setDomainsLoading(true);
    try {
      const res = await api.listDomains();
      if (seq !== domainSeqRef.current) return 'stale';
      if (!res || !Array.isArray(res.domains)) {
        throw new Error('域名状态响应格式异常');
      }
      setDomains(res.domains);
      setMailHost(typeof res.mail_host === 'string' ? res.mail_host : '');
      setDomainsError(null);
      setDomainsStatus('ok');
      setDomainsUpdatedAt(new Date().toISOString());
      return 'ok';
    } catch (err) {
      if (seq !== domainSeqRef.current) return 'stale';
      setDomainsError(
        err instanceof Error && err.message ? err.message : '域名状态获取失败'
      );
      setDomainsStatus('error');
      return 'error';
    } finally {
      if (seq === domainSeqRef.current) setDomainsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDomains();
    return () => {
      domainSeqRef.current++;
    };
  }, [loadDomains]);

  const hasDomainData = domainsUpdatedAt !== null;
  const connBusy = checkingConn || domainsLoading;

  const activeDomains = useMemo(
    () =>
      domains.filter(
        (d) => (Array.isArray(d.accounts) && d.accounts.length > 0) || d.idle?.connected === true
      ),
    [domains]
  );

  const connectedDomainsCount = useMemo(
    () => activeDomains.filter((d) => d.idle?.connected === true).length,
    [activeDomains]
  );

  const desktopNotifyStatus: { tone: StatusDotTone; label: string } = (() => {
    if (desktopNotifyPermission === 'unsupported') {
      return { tone: 'muted', label: '浏览器不支持' };
    }
    if (desktopNotifyPermission === 'denied') {
      return { tone: 'err', label: '浏览器已拦截' };
    }
    if (desktopNotifyEnabled && desktopNotifyPermission === 'granted') {
      return { tone: 'ok', label: '已开启' };
    }
    return { tone: 'muted', label: '已关闭' };
  })();

  const handleSelectTab = useCallback(
    (next: SettingsTab) => {
      setActiveTab(next);
      if (next === 'perf') setPerfMounted(true);
      const nextParams = new URLSearchParams(searchParams);
      if (next === 'status') nextParams.delete('tab');
      else nextParams.set('tab', next);
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const handleTabKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number,
    refs: React.MutableRefObject<Array<HTMLButtonElement | null>>
  ) => {
    let nextIndex = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIndex = (index + 1) % SETTINGS_TABS.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIndex = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = SETTINGS_TABS.length - 1;
    }
    if (nextIndex < 0) return;
    e.preventDefault();
    const target = SETTINGS_TABS[nextIndex];
    handleSelectTab(target.id);
    refs.current[nextIndex]?.focus();
  };

  const handleCheckConn = async () => {
    if (checkingConnRef.current) return;
    checkingConnRef.current = true;
    setCheckingConn(true);
    try {
      try {
        await refreshSession();
      } catch (err) {
        toast.error(err instanceof Error && err.message ? err.message : '会话检查失败');
        return;
      }
      const domainResult = await loadDomains();
      if (domainResult === 'stale') return;
      if (domainResult === 'ok') {
        toast.success(
          sseConnected
            ? '会话正常，域名状态已更新'
            : '会话正常，实时推送重连中，域名状态已更新'
        );
      } else {
        toast.error('会话正常，域名状态获取失败');
      }
    } finally {
      checkingConnRef.current = false;
      setCheckingConn(false);
    }
  };

  const handleRetryDomains = async () => {
    const result = await loadDomains();
    if (result === 'ok') toast.success('域名状态已更新');
    else if (result === 'error') toast.error('域名状态获取失败');
  };

  const handleTopbarRefresh = () => {
    if (activeTab === 'perf') {
      setPerfRefreshNonce((n) => n + 1);
      return;
    }
    if (activeTab === 'security') {
      if (sessionRefreshRef.current) return;
      sessionRefreshRef.current = true;
      void refreshSession()
        .then(() => toast.success('会话状态已刷新'))
        .catch((err) => toast.error(err instanceof Error ? err.message : '刷新会话失败'))
        .finally(() => {
          sessionRefreshRef.current = false;
        });
      return;
    }
    void handleCheckConn();
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingPwd) return;
    setPwdError(null);
    setPwdInvalidField(null);
    const fail = (field: 'curr' | 'new' | 'confirm', id: string, message: string) => {
      setPwdInvalidField(field);
      setPwdError(message);
      toast.error(message);
      document.getElementById(id)?.focus();
    };
    if (!currPwd) {
      fail('curr', 'curr-pwd', '请填写当前密码');
      return;
    }
    if (!newPwd) {
      fail('new', 'new-pwd', '请填写新密码');
      return;
    }
    if (!confirmPwd) {
      fail('confirm', 'confirm-pwd', '请再次输入确认新密码');
      return;
    }
    if (!newPwdBytesValid) {
      fail('new', 'new-pwd', '新密码 UTF-8 长度需为 12–72 字节');
      return;
    }
    if (!pwdMatched) {
      fail('confirm', 'confirm-pwd', '两次输入的新密码不一致');
      return;
    }
    setSavingPwd(true);
    try {
      await api.changePassword(currPwd, newPwd);
      setCurrPwd('');
      setNewPwd('');
      setConfirmPwd('');
      toast.success('管理员密码已更新，请使用新密码重新登录');
      await logout();
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '修改失败';
      setPwdError(message);
      toast.error(message);
    } finally {
      setSavingPwd(false);
    }
  };

  return (
    <BlurFade duration={0.28} offset={4} blur="3px" className="console-settings-scope space-y-4">
      <PageTopbar
        title="设置与状态"
        badge={
          <StatusDot
            pill
            tone={sseConnected ? 'ok' : 'warn'}
            label={sseConnected ? '实时在线' : '实时重连中'}
            className="max-[420px]:hidden"
          />
        }
        actions={
          <>
            {/* Desktop/tablet integrated segmented tabs inside 52px topbar */}
            <SlidingSegments
              selection={activeTab}
              role="tablist"
              aria-label="设置与状态页签"
              className="op-seg-tabs hidden sm:inline-flex"
            >
              {SETTINGS_TABS.map((tab, idx) => {
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    ref={(el) => {
                      desktopTabRefs.current[idx] = el;
                    }}
                    id={`settings-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`settings-panel-${tab.id}`}
                    tabIndex={selected ? 0 : -1}
                    data-active={selected ? 'true' : 'false'}
                    className="op-seg-tab"
                    onClick={() => handleSelectTab(tab.id)}
                    onKeyDown={(e) => handleTabKeyDown(e, idx, desktopTabRefs)}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </SlidingSegments>

            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-[30px] rounded-[7px] px-2.5 text-[12px]"
              onClick={handleTopbarRefresh}
              disabled={activeTab === 'status' && connBusy}
              aria-label="刷新当前页签状态"
            >
              <RefreshCw
                className={`size-3.5 ${activeTab === 'status' && connBusy ? 'animate-spin' : ''}`}
                strokeWidth={1.7}
              />
              <span className="hidden md:inline">刷新</span>
            </Button>
          </>
        }
      />

      {/* Mobile compact tab strip (keeps 52px mobile topbar uncrowded) */}
      <div className="sm:hidden">
        <SlidingSegments
          selection={activeTab}
          role="tablist"
          aria-label="设置与状态页签"
          className="op-seg-tabs grid w-full grid-cols-3"
        >
          {SETTINGS_TABS.map((tab, idx) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  mobileTabRefs.current[idx] = el;
                }}
                id={`settings-tab-mobile-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`settings-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                data-active={selected ? 'true' : 'false'}
                className="op-seg-tab w-full"
                onClick={() => handleSelectTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx, mobileTabRefs)}
              >
                {tab.label}
              </button>
            );
          })}
        </SlidingSegments>
      </div>

      {/* Tab 1: System Status (Asymmetric 7:5 Layout) */}
      <section
        id="settings-panel-status"
        role="tabpanel"
        aria-labelledby="settings-tab-status"
        hidden={activeTab !== 'status'}
      >
        <div className="console-settings-status-grid">
          {/* Left 7fr: Connection, Session, Notifications & API Docs */}
          <div className="op-card flex min-w-0 flex-col gap-4 p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h2
                  className="text-[14px] leading-snug font-semibold tracking-[-0.01em]"
                  style={{ color: 'var(--op-text-1)' }}
                >
                  当前连接与会话
                </h2>
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--op-text-3)' }}>
                  自动从当前 URL 识别后台前缀与实时推送通道
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 rounded-[7px] px-2.5 text-[12px]"
                onClick={() => void handleCheckConn()}
                disabled={connBusy}
              >
                <RefreshCw
                  className={`size-3 ${connBusy ? 'animate-spin' : ''}`}
                  strokeWidth={1.7}
                />
                检测连接
              </Button>
            </div>

            <div className="op-card-recessed console-kv-list overflow-hidden">
              <div className="console-kv-row">
                <span className="console-kv-key">当前站点</span>
                <span className="console-kv-val console-mono">{window.location.origin}</span>
              </div>
              <div className="console-kv-row">
                <span className="console-kv-key">后台前缀</span>
                <span className="console-kv-val console-mono">
                  {maskAdminPrefix(detectAdminBase())}
                </span>
              </div>
              <div className="console-kv-row">
                <span className="console-kv-key">管理员</span>
                <span className="console-kv-val">{session?.admin?.username || 'admin'}</span>
              </div>
              <div className="console-kv-row">
                <span className="console-kv-key">会话到期</span>
                <span className="console-kv-val console-mono">
                  {formatShortTime(session?.expires_at)}
                </span>
              </div>
              <div className="console-kv-row items-center">
                <span className="console-kv-key">会话</span>
                <StatusDot
                  tone={session ? 'ok' : 'warn'}
                  label={session ? '会话有效' : '待确认'}
                  className="text-[12px]"
                />
              </div>
              <div className="console-kv-row items-center">
                <span className="console-kv-key">实时推送</span>
                <StatusDot
                  tone={sseConnected ? 'ok' : 'warn'}
                  label={sseConnected ? '实时在线' : '等待重连'}
                  className="text-[12px]"
                />
              </div>
              <div className="console-kv-row items-center">
                <span className="console-kv-key">域名监听</span>
                <StatusDot
                  tone={
                    domainsStatus === 'error'
                      ? 'warn'
                      : domainsStatus === 'ok' && hasDomainData
                        ? activeDomains.length === 0
                          ? 'muted'
                          : connectedDomainsCount === activeDomains.length
                            ? 'ok'
                            : 'warn'
                        : 'muted'
                  }
                  label={
                    domainsStatus === 'error'
                      ? hasDomainData
                        ? `获取失败 · 上次 ${connectedDomainsCount} / ${activeDomains.length} 在线`
                        : '获取失败 · 待确认'
                      : domainsStatus === 'loading' && !hasDomainData
                        ? '域名状态读取中'
                        : hasDomainData
                          ? activeDomains.length === 0
                            ? '暂无监听域名'
                            : `${connectedDomainsCount} / ${activeDomains.length} 在线`
                          : '待确认'
                  }
                  className="text-[12px]"
                />
              </div>
              {mailHost ? (
                <div className="console-kv-row">
                  <span className="console-kv-key">MX 主机</span>
                  <span className="console-kv-val console-mono">{mailHost}</span>
                </div>
              ) : null}
            </div>

            {/* Desktop Notification Sub-cabin */}
            <div className="op-card-recessed space-y-2.5 p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <BellRing
                      className="size-3.5 shrink-0"
                      strokeWidth={1.75}
                      style={{ color: 'var(--op-text-2)' }}
                    />
                    <span
                      className="text-[13px] font-semibold"
                      style={{ color: 'var(--op-text-1)' }}
                    >
                      桌面新邮件提醒
                    </span>
                  </div>
                  <p
                    className="mt-1 text-[12px] leading-relaxed"
                    style={{ color: 'var(--op-text-3)' }}
                  >
                    新邮件或验证码到达时通过浏览器桌面通知提醒，仅在本页授权后生效。
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2.5">
                  <StatusDot
                    tone={desktopNotifyStatus.tone}
                    label={desktopNotifyStatus.label}
                    className="text-[11.5px]"
                  />
                  <Switch
                    checked={desktopNotifyEnabled && desktopNotifyPermission === 'granted'}
                    onCheckedChange={(checked) => {
                      void setDesktopNotifyEnabled(checked);
                    }}
                    disabled={desktopNotifyPermission === 'unsupported'}
                    aria-label="桌面新邮件提醒"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-7 rounded-[7px] px-2.5 text-[12px]"
                  onClick={() => void sendTestDesktopNotification()}
                  disabled={desktopNotifyPermission !== 'granted'}
                >
                  测试通知
                </Button>
              </div>
            </div>

            {/* OpenAPI / Swagger Docs Entry */}
            <div
              className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t pt-3.5"
              style={{ borderColor: 'var(--op-border-subtle)' }}
            >
              <span className="console-mono text-[11.5px]" style={{ color: 'var(--op-text-3)' }}>
                {maskAdminPrefix(api.getDocsUrl())}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-7 rounded-[7px] px-2.5 text-[12px]"
                asChild
              >
                <a href={api.getDocsUrl()} target="_blank" rel="noreferrer">
                  <ExternalLink className="size-3.5" strokeWidth={1.7} />
                  OpenAPI / Swagger 文档
                </a>
              </Button>
            </div>
          </div>

          {/* Right 5fr: Active Domain IDLE Listeners */}
          <div className="op-card flex min-w-0 flex-col gap-3.5 p-4 sm:p-5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h2
                  className="text-[14px] leading-snug font-semibold tracking-[-0.01em]"
                  style={{ color: 'var(--op-text-1)' }}
                >
                  活跃域名 IDLE 状态
                </h2>
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--op-text-3)' }}>
                  已关联主号或正在监听的 Maddy 中转域名
                </p>
                {hasDomainData && domainsUpdatedAt ? (
                  <p className="mt-0.5 text-[11px]" style={{ color: 'var(--op-text-3)' }}>
                    {domainsStatus === 'error'
                      ? `上次 ${connectedDomainsCount} / ${activeDomains.length} 在线 · 上次成功于 ${formatShortTime(domainsUpdatedAt)}`
                      : `更新于 ${formatShortTime(domainsUpdatedAt)}`}
                  </p>
                ) : null}
              </div>
              <span className="console-topbar-count shrink-0">
                {domainsStatus === 'error'
                  ? '获取失败'
                  : hasDomainData
                    ? `${connectedDomainsCount} / ${activeDomains.length} 在线`
                    : '读取中…'}
              </span>
            </div>

            {domainsStatus === 'error' && hasDomainData ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] border px-3 py-2 text-[12px]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--op-status-warn) 32%, var(--op-border))',
                  backgroundColor: 'var(--op-recessed)',
                  color: 'var(--op-text-2)',
                }}
              >
                <span className="min-w-0 break-words">
                  {`更新失败 · 上次 ${connectedDomainsCount} / ${activeDomains.length} 在线 · 上次成功于 ${formatShortTime(domainsUpdatedAt)}`}
                  {domainsError ? `（${domainsError}）` : ''}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-7 rounded-[7px] px-2.5 text-[12px]"
                  onClick={() => void handleRetryDomains()}
                  disabled={domainsLoading}
                >
                  重试域名检查
                </Button>
              </div>
            ) : null}

            {!hasDomainData && domainsStatus === 'loading' ? (
              <div className="op-card-recessed flex flex-1 items-center justify-center gap-2 px-4 py-10 text-center">
                <Loader2
                  className="size-3.5 animate-spin"
                  strokeWidth={1.7}
                  style={{ color: 'var(--op-text-3)' }}
                />
                <p className="text-[12.5px]" style={{ color: 'var(--op-text-3)' }}>
                  正在读取域名监听状态…
                </p>
              </div>
            ) : !hasDomainData && domainsStatus === 'error' ? (
              <div
                className="op-card-recessed flex flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center"
                role="alert"
              >
                <Globe
                  className="size-4"
                  strokeWidth={1.7}
                  style={{ color: 'var(--op-text-3)' }}
                />
                <p className="text-[12.5px]" style={{ color: 'var(--op-text-3)' }}>
                  域名状态获取失败，当前无法确认监听状态
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-7 rounded-[7px] px-2.5 text-[12px]"
                  onClick={() => void handleRetryDomains()}
                  disabled={domainsLoading}
                >
                  重试域名检查
                </Button>
              </div>
            ) : activeDomains.length === 0 ? (
              <div className="op-card-recessed flex flex-1 flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
                <Globe
                  className="size-4"
                  strokeWidth={1.7}
                  style={{ color: 'var(--op-text-3)' }}
                />
                <p className="text-[12.5px]" style={{ color: 'var(--op-text-3)' }}>
                  暂无活跃域名监听数据
                </p>
              </div>
            ) : (
              <div className="console-domain-list flex-1">
                {activeDomains.map((d) => {
                  const idleState =
                    d.idle?.connected === true
                      ? 'connected'
                      : d.idle?.connected === false
                        ? 'disconnected'
                        : 'unknown';
                  const connected = idleState === 'connected';
                  const aliasCount = d.accounts.reduce<number | null>(
                    (sum, acc) => sum === null || acc.alias_count === null ? null : sum + acc.alias_count,
                    0
                  );
                  const dotNode = (
                    <StatusDot
                      tone={connected ? 'ok' : idleState === 'disconnected' ? 'err' : 'muted'}
                      label={
                        connected
                          ? '实时监听中'
                          : idleState === 'disconnected'
                            ? '未连接'
                            : '待确认'
                      }
                      className="text-[11.5px]"
                    />
                  );
                  return (
                    <div key={d.domain} className="console-domain-row">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="console-account-icon size-8 rounded-[8px]">
                          <Globe className="size-3.5" strokeWidth={1.7} />
                        </span>
                        <div className="min-w-0">
                          <p
                            className="truncate text-[13px] leading-snug font-semibold"
                            style={{ color: 'var(--op-text-1)' }}
                            title={d.domain}
                          >
                            {d.domain}
                          </p>
                          <p
                            className="console-mono truncate text-[11.5px]"
                            style={{ color: 'var(--op-text-3)' }}
                            title={d.idle?.mailbox || `inbox@${d.domain}`}
                          >
                            {d.idle?.mailbox || `inbox@${d.domain}`}
                          </p>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2.5">
                        {aliasCount !== 0 ? (
                          <span
                            className="console-mono hidden text-[11.5px] sm:inline"
                            style={{ color: 'var(--op-text-3)' }}
                          >
                            {aliasCount ?? '—'} 邮箱
                          </span>
                        ) : null}
                        {!connected && d.idle?.last_error ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="inline-flex cursor-help">{dotNode}</span>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-[300px] break-all">
                              {d.idle.last_error}
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          dotNode
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Tab 2: Performance Monitoring */}
      <section
        id="settings-panel-perf"
        role="tabpanel"
        aria-labelledby="settings-tab-perf"
        hidden={activeTab !== 'perf'}
      >
        {perfMounted ? <PerformancePanel refreshSignal={perfRefreshNonce} /> : null}
      </section>

      {/* Tab 3: Security Settings (Centered Restrained Layout) */}
      <section
        id="settings-panel-security"
        role="tabpanel"
        aria-labelledby="settings-tab-security"
        hidden={activeTab !== 'security'}
      >
        <div className="console-settings-security-grid">
          <div className="op-card flex min-w-0 flex-col gap-4 p-4 sm:p-5">
            <div className="flex items-start gap-3">
              <span className="console-account-icon size-8 rounded-[8px]">
                <KeyRound className="size-3.5" strokeWidth={1.7} />
              </span>
              <div className="min-w-0">
                <h2
                  className="text-[14px] leading-snug font-semibold tracking-[-0.01em]"
                  style={{ color: 'var(--op-text-1)' }}
                >
                  修改管理员密码
                </h2>
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--op-text-3)' }}>
                  更新后所有现有管理员会话将立即失效，请使用新密码重新登录
                </p>
              </div>
            </div>

            <form
              onSubmit={handleChangePassword}
              className="space-y-3.5"
              aria-label="修改管理员密码"
            >
              <input
                type="text"
                name="username"
                autoComplete="username"
                value={session?.admin?.username || 'admin'}
                readOnly
                tabIndex={-1}
                aria-hidden="true"
                className="sr-only"
              />
              <div className="space-y-1.5">
                <label
                  htmlFor="curr-pwd"
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--op-text-2)' }}
                >
                  当前密码
                </label>
                <Input
                  id="curr-pwd"
                  name="current-password"
                  type="password"
                  value={currPwd}
                  onChange={(e) => {
                    setCurrPwd(e.target.value);
                    setPwdError(null);
                    setPwdInvalidField(null);
                  }}
                  autoComplete="current-password"
                  aria-invalid={pwdInvalidField === 'curr' || undefined}
                  aria-describedby={pwdInvalidField === 'curr' ? 'pwd-form-error' : undefined}
                  className="h-9 text-[13px]"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="new-pwd"
                    className="text-[12px] font-medium"
                    style={{ color: 'var(--op-text-2)' }}
                  >
                    新密码（12–72 字节）
                  </label>
                  <span
                    className="console-mono text-[11px]"
                    style={{
                      color: !newPwd
                        ? 'var(--op-text-3)'
                        : newPwdBytesValid
                          ? 'var(--op-status-ok-text)'
                          : 'var(--op-status-err-text)',
                    }}
                  >
                    {newPwdBytes} / 72 字节
                  </span>
                </div>
                <Input
                  id="new-pwd"
                  name="new-password"
                  type="password"
                  value={newPwd}
                  onChange={(e) => {
                    setNewPwd(e.target.value);
                    setPwdError(null);
                    setPwdInvalidField(null);
                  }}
                  autoComplete="new-password"
                  aria-invalid={pwdInvalidField === 'new' || undefined}
                  aria-describedby={
                    pwdInvalidField === 'new' ? 'pwd-new-hint pwd-form-error' : 'pwd-new-hint'
                  }
                  className="h-9 text-[13px]"
                />
                <p
                  id="pwd-new-hint"
                  className="text-[11.5px] tabular-nums"
                  style={{
                    color: !newPwd
                      ? 'var(--op-text-3)'
                      : newPwdBytesValid
                        ? 'var(--op-text-3)'
                        : 'var(--op-status-err-text)',
                  }}
                >
                  当前 {newPwdBytes} 字节（UTF-8，需 12–72 字节）
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="confirm-pwd"
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--op-text-2)' }}
                >
                  确认新密码
                </label>
                <Input
                  id="confirm-pwd"
                  name="confirm-password"
                  type="password"
                  value={confirmPwd}
                  onChange={(e) => {
                    setConfirmPwd(e.target.value);
                    setPwdError(null);
                    setPwdInvalidField(null);
                  }}
                  autoComplete="new-password"
                  aria-invalid={
                    pwdInvalidField === 'confirm' || (Boolean(confirmPwd) && !pwdMatched) || undefined
                  }
                  aria-describedby={
                    pwdInvalidField === 'confirm'
                      ? 'pwd-confirm-error pwd-form-error'
                      : confirmPwd && !pwdMatched
                        ? 'pwd-confirm-error'
                        : undefined
                  }
                  className="h-9 text-[13px]"
                />
                {confirmPwd && !pwdMatched ? (
                  <p
                    id="pwd-confirm-error"
                    className="text-[11.5px]"
                    style={{ color: 'var(--op-status-err-text)' }}
                  >
                    两次输入的新密码不一致
                  </p>
                ) : null}
              </div>

              {pwdError ? (
                <p
                  id="pwd-form-error"
                  role="alert"
                  className="text-[11.5px] break-words"
                  style={{ color: 'var(--op-status-err-text)' }}
                >
                  {pwdError}
                </p>
              ) : null}

              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-3.5"
                style={{ borderColor: 'var(--op-border-subtle)' }}
              >
                <p className="text-[11.5px]" style={{ color: 'var(--op-text-3)' }}>
                  修改后需立即重新登录
                </p>
                <Button type="submit" size="sm" disabled={savingPwd}>
                  {savingPwd ? (
                    <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} />
                  ) : null}
                  保存新密码
                </Button>
              </div>
            </form>
          </div>

          <div className="op-card-recessed flex min-w-0 flex-col gap-4 p-4 sm:p-5">
            <div className="flex items-start gap-3">
              <span
                className="grid size-8 shrink-0 place-items-center rounded-[8px] border"
                style={{
                  backgroundColor: 'var(--op-sheet)',
                  borderColor: 'var(--op-border)',
                  color: 'var(--op-text-2)',
                }}
              >
                <ShieldCheck className="size-3.5" strokeWidth={1.7} />
              </span>
              <div className="min-w-0">
                <h2
                  className="text-[14px] leading-snug font-semibold tracking-[-0.01em]"
                  style={{ color: 'var(--op-text-1)' }}
                >
                  会话与安全退出
                </h2>
                <p className="mt-0.5 text-[12px]" style={{ color: 'var(--op-text-3)' }}>
                  当前管理员登录态概览
                </p>
              </div>
            </div>

            <div
              className="console-kv-list overflow-hidden rounded-[9px] border"
              style={{
                backgroundColor: 'var(--op-sheet)',
                borderColor: 'var(--op-border-subtle)',
              }}
            >
              <div className="console-kv-row">
                <span className="console-kv-key">管理员</span>
                <span className="console-kv-val">{session?.admin?.username || 'admin'}</span>
              </div>
              <div className="console-kv-row">
                <span className="console-kv-key">会话到期</span>
                <span className="console-kv-val console-mono">
                  {formatShortTime(session?.expires_at)}
                </span>
              </div>
              <div className="console-kv-row">
                <span className="console-kv-key">后台前缀</span>
                <span className="console-kv-val console-mono">
                  {maskAdminPrefix(detectAdminBase())}
                </span>
              </div>
            </div>

            <p className="text-[12px] leading-relaxed" style={{ color: 'var(--op-text-3)' }}>
              在公共或临时设备操作完成后，建议立即退出当前会话以撤销本地 Cookie 与凭证。
            </p>

            <div
              className="mt-auto flex flex-wrap gap-2 border-t pt-3.5"
              style={{ borderColor: 'var(--op-border-subtle)' }}
            >
              <Button type="button" variant="destructive" size="sm" onClick={() => logout()}>
                <LogOut className="size-3.5" strokeWidth={1.7} />
                退出登录
              </Button>
            </div>
          </div>
        </div>
      </section>
    </BlurFade>
  );
}
