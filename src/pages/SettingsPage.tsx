import React, { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Globe, Loader2, LogOut, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { MetricListRow, SectionCardHeading } from '@/design-system/patterns';
import { PerformancePanel } from '../components/PerformancePanel';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import { detectAdminBase, maskAdminPrefix } from '../lib/runtime';
import type { DomainEntry } from '../lib/types';

export function SettingsPage() {
  const { session, sseConnected, logout, refreshSession } = useAuth();
  const [domains, setDomains] = useState<DomainEntry[]>([]);
  const [mailHost, setMailHost] = useState('');
  const [loading, setLoading] = useState(false);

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

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-2">
        <Card className="space-y-4 p-4 sm:p-5">
          <SectionCardHeading
            className="ds-heading-safe"
            title="当前连接与会话"
            subtitle="运行时自动从当前 URL 识别后台前缀"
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

          <div className="ds-metric-list space-y-1">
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

          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" asChild>
              <a href={api.getDocsUrl()} target="_blank" rel="noreferrer">
                <ExternalLink className="size-3.5" strokeWidth={1.7} />
                OpenAPI / Swagger 文档
              </a>
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={() => logout()}>
              <LogOut className="size-3.5" strokeWidth={1.7} />
              退出登录
            </Button>
          </div>
        </Card>

        <Card className="space-y-4 p-4 sm:p-5">
          <SectionCardHeading
            className="ds-heading-safe"
            title="修改管理员密码"
            subtitle="更新后请妥善保存新密码"
          />
          <form onSubmit={handleChangePassword} className="space-y-3">
            <div className="space-y-1.5">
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
            <div className="space-y-1.5">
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
                当前 {newPwdBytes} 字节（UTF-8，至少 12 字节、最多 72 字节）
              </p>
            </div>
            <div className="space-y-1.5">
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
            <Button type="submit" disabled={savingPwd}>
              {savingPwd ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} /> : null}
              保存新密码
            </Button>
          </form>
        </Card>
      </div>

      <Card className="p-4 sm:p-5">
        <SectionCardHeading
          className="ds-tabular-badge ds-heading-safe"
          title="活跃域名 IDLE 状态"
          subtitle="仅展示已关联主号或正在实时监听的域名"
          badge={`${activeDomains.length} 个`}
        />
        <div className="mt-4 space-y-1">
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

      <PerformancePanel />
    </BlurFade>
  );
}
