import React, { useCallback, useEffect, useState } from 'react';
import { BellRing, ExternalLink, Globe, Loader2, LogOut, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { MetricListRow, SectionCardHeading } from '@/design-system/patterns';
import { StatusPill } from '../components/MailBadges';
import { PerformancePanel } from '../components/PerformancePanel';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import { detectAdminBase, maskAdminPrefix } from '../lib/runtime';
import type { DomainEntry } from '../lib/types';
import './console-layout.css';

type SettingsTab = 'status' | 'perf' | 'security';

export function SettingsPage() {
  const {
    session,
    sseConnected,
    desktopNotifyEnabled,
    desktopNotifyPermission,
    setDesktopNotifyEnabled,
    sendTestDesktopNotification,
    logout,
    refreshSession,
  } = useAuth();
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [mailHost, setMailHost] = useState('');
  const [loading, setLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTab>('status');
  const [perfMounted, setPerfMounted] = useState(false);

  const [currPwd, setCurrPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [savingPwd, setSavingPwd] = useState(false);
  const newPwdBytes = new TextEncoder().encode(newPwd).length;
  const newPwdBytesValid = newPwdBytes >= 12 && newPwdBytes <= 72;
  const pwdMatched = Boolean(newPwd) && newPwd === confirmPwd;

  const loadDomains = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listDomains();
      setDomains(Array.isArray(res.domains) ? res.domains : []);
      setMailHost(res.mail_host || '');
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDomains();
  }, [loadDomains]);

  const activeDomains = domains.filter(
    (d) => (Array.isArray(d.accounts) && d.accounts.length > 0) || Boolean(d.idle?.connected)
  );

  const desktopNotifyStatus = (() => {
    if (desktopNotifyPermission === 'unsupported') {
      return { tone: 'neutral' as const, label: '浏览器不支持' };
    }
    if (desktopNotifyPermission === 'denied') {
      return { tone: 'danger' as const, label: '浏览器已拦截' };
    }
    if (desktopNotifyEnabled && desktopNotifyPermission === 'granted') {
      return { tone: 'success' as const, label: '已开启' };
    }
    return { tone: 'neutral' as const, label: '已关闭' };
  })();

  const handleCheckConn = async () => {
    try {
      await refreshSession();
      await loadDomains();
      toast.success('连接正常');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '连接失败');
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currPwd || !newPwd || !confirmPwd) {
      toast.error('请完整填写当前密码、新密码与确认新密码');
      return;
    }
    if (!newPwdBytesValid) {
      toast.error('新密码 UTF-8 长度需为 12–72 字节');
      return;
    }
    if (!pwdMatched) {
      toast.error('两次输入的新密码不一致');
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
      toast.error(err instanceof Error ? err.message : '修改失败');
    } finally {
      setSavingPwd(false);
    }
  };

  const handleTabChange = (val: string) => {
    const next: SettingsTab = val === 'perf' || val === 'security' ? val : 'status';
    setActiveTab(next);
    if (next === 'perf') setPerfMounted(true);
  };

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="console-settings-scope">
      <Tabs value={activeTab} onValueChange={handleTabChange} className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="min-w-0">
            <h1 className="text-base font-semibold leading-tight" style={{ color: 'var(--ds-text-primary)' }}>
              设置与状态
            </h1>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--ds-text-muted)' }}>
              运行连接、性能监控与管理员安全
            </p>
          </div>
          <TabsList className="h-9 w-full sm:w-fit" aria-label="设置与状态页签">
            <TabsTrigger value="status" className="px-3 text-xs sm:text-sm">
              运行状态
            </TabsTrigger>
            <TabsTrigger value="perf" className="px-3 text-xs sm:text-sm">
              性能监控
            </TabsTrigger>
            <TabsTrigger value="security" className="px-3 text-xs sm:text-sm">
              账户安全
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent
          value="status"
          className="mt-0 data-[state=inactive]:hidden"
        >
          <div className="console-settings-grid">
            <Card className="flex h-full min-w-0 flex-col gap-4 p-4 sm:p-5">
              <SectionCardHeading
                className="ds-heading-safe"
                title="当前连接与会话"
                subtitle="自动从当前 URL 识别后台前缀"
                rightSlot={
                  <Button type="button" variant="outline" size="xs" onClick={handleCheckConn}>
                    <RefreshCw
                      className={`size-3 ${loading ? 'animate-spin' : ''}`}
                      strokeWidth={1.7}
                    />
                    检测连接
                  </Button>
                }
              />

              <div className="ds-metric-list space-y-0.5">
                <MetricListRow
                  tone="neutral"
                  title="当前站点"
                  value={window.location.origin}
                />
                <MetricListRow
                  tone="neutral"
                  title="后台前缀"
                  value={maskAdminPrefix(detectAdminBase())}
                />
                <MetricListRow
                  tone="neutral"
                  title="管理员"
                  value={session?.admin?.username || 'admin'}
                />
                <MetricListRow
                  tone="neutral"
                  title="会话到期"
                  value={formatShortTime(session?.expires_at)}
                />
                <MetricListRow
                  tone={sseConnected ? 'teal' : 'neutral'}
                  title="SSE 推送"
                  badge={sseConnected ? '实时在线' : '等待重连'}
                />
                {mailHost ? (
                  <MetricListRow
                    tone="blue"
                    title="MX 主机"
                    value={mailHost}
                  />
                ) : null}
              </div>

              <div
                className="border-t pt-3.5"
                style={{ borderColor: 'var(--ds-border-default)' }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <BellRing
                        className="size-3.5 shrink-0"
                        strokeWidth={1.7}
                        style={{ color: 'var(--ds-text-subtle)' }}
                      />
                      <span
                        className="text-sm font-semibold"
                        style={{ color: 'var(--ds-text-primary)' }}
                      >
                        桌面新邮件提醒
                      </span>
                    </div>
                    <p
                      className="mt-1 text-xs leading-relaxed"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      新邮件或验证码到达时通过浏览器桌面通知提醒，仅在本页授权后生效。
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <StatusPill tone={desktopNotifyStatus.tone} bordered>
                      {desktopNotifyStatus.label}
                    </StatusPill>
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
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void sendTestDesktopNotification()}
                    disabled={desktopNotifyPermission !== 'granted'}
                  >
                    测试通知
                  </Button>
                </div>
              </div>

              <div className="mt-auto flex flex-wrap gap-2 border-t pt-3.5" style={{ borderColor: 'var(--ds-border-default)' }}>
                <Button type="button" variant="outline" size="sm" asChild>
                  <a href={api.getDocsUrl()} target="_blank" rel="noreferrer">
                    <ExternalLink className="size-3.5" strokeWidth={1.7} />
                    OpenAPI / Swagger 文档
                  </a>
                </Button>
              </div>
            </Card>

            <Card className="flex h-full min-w-0 flex-col gap-4 p-4 sm:p-5">
              <SectionCardHeading
                className="ds-tabular-badge ds-heading-safe"
                title="活跃域名 IDLE 状态"
                subtitle="已关联主号或正在监听的域名"
                badge={`${activeDomains.length} 个`}
              />
              <div className="console-settings-domain-list space-y-0.5">
                {activeDomains.length === 0 ? (
                  <p className="py-8 text-center text-xs" style={{ color: 'var(--ds-text-muted)' }}>
                    暂无活跃域名数据
                  </p>
                ) : (
                  activeDomains.map((d) => (
                    <MetricListRow
                      key={d.domain}
                      icon={<Globe className="size-4" strokeWidth={1.7} />}
                      tone={d.idle?.connected ? 'teal' : 'coral'}
                      title={d.domain}
                      subtitle={d.idle?.mailbox || `inbox@${d.domain}`}
                      badge={d.idle?.connected ? '实时监听中' : '未连接'}
                    />
                  ))
                )}
              </div>
            </Card>
          </div>
        </TabsContent>

        <TabsContent
          value="perf"
          className="mt-0 data-[state=inactive]:hidden"
        >
          {perfMounted ? <PerformancePanel /> : null}
        </TabsContent>

        <TabsContent
          value="security"
          className="mt-0 data-[state=inactive]:hidden"
        >
          <div className="console-settings-grid">
            <Card className="flex h-full min-w-0 flex-col gap-4 p-4 sm:p-5">
              <SectionCardHeading
                className="ds-heading-safe"
                title="修改管理员密码"
                subtitle="更新后请妥善保存新密码"
              />
              <form onSubmit={handleChangePassword} className="space-y-3">
                <div className="space-y-1">
                  <label htmlFor="curr-pwd" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                    当前密码
                  </label>
                  <Input
                    id="curr-pwd"
                    type="password"
                    value={currPwd}
                    onChange={(e) => setCurrPwd(e.target.value)}
                    autoComplete="current-password"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="new-pwd" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                    新密码（12–72 字节）
                  </label>
                  <Input
                    id="new-pwd"
                    type="password"
                    value={newPwd}
                    onChange={(e) => setNewPwd(e.target.value)}
                    autoComplete="new-password"
                  />
                  <p
                    className="text-xs tabular-nums"
                    style={{
                      color: !newPwd
                        ? 'var(--ds-text-muted)'
                        : newPwdBytesValid
                          ? 'var(--ds-text-muted)'
                          : 'var(--ds-status-danger-text)',
                    }}
                  >
                    当前 {newPwdBytes} 字节（UTF-8，12–72 字节）
                  </p>
                </div>
                <div className="space-y-1">
                  <label htmlFor="confirm-pwd" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                    确认新密码
                  </label>
                  <Input
                    id="confirm-pwd"
                    type="password"
                    value={confirmPwd}
                    onChange={(e) => setConfirmPwd(e.target.value)}
                    autoComplete="new-password"
                  />
                  {confirmPwd && !pwdMatched ? (
                    <p className="text-xs" style={{ color: 'var(--ds-status-danger-text)' }}>
                      两次输入的新密码不一致
                    </p>
                  ) : null}
                </div>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--ds-text-muted)' }}>
                  修改密码后，所有现有管理员会话将立即失效，需要重新登录。
                </p>
                <Button type="submit" size="sm" disabled={savingPwd}>
                  {savingPwd ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} /> : null}
                  保存新密码
                </Button>
              </form>
            </Card>

            <Card className="flex h-full min-w-0 flex-col gap-4 p-4 sm:p-5">
              <SectionCardHeading
                className="ds-heading-safe"
                title="会话与退出"
                subtitle="当前管理员登录态管理"
              />
              <div className="ds-metric-list space-y-0.5">
                <MetricListRow
                  tone="neutral"
                  title="管理员"
                  value={session?.admin?.username || 'admin'}
                />
                <MetricListRow
                  tone="neutral"
                  title="会话到期"
                  value={formatShortTime(session?.expires_at)}
                />
                <MetricListRow
                  tone="neutral"
                  title="后台前缀"
                  value={maskAdminPrefix(detectAdminBase())}
                />
              </div>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--ds-text-muted)' }}>
                在公共或临时设备操作完成后，请退出当前会话。
              </p>
              <div className="mt-auto flex flex-wrap gap-2 border-t pt-3.5" style={{ borderColor: 'var(--ds-border-default)' }}>
                <Button type="button" variant="destructive" size="sm" onClick={() => logout()}>
                  <LogOut className="size-3.5" strokeWidth={1.7} />
                  退出登录
                </Button>
              </div>
            </Card>
          </div>
        </TabsContent>
      </Tabs>
    </BlurFade>
  );
}
