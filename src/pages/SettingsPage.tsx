import React, { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Globe, Loader2, LogOut, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { MetricListRow, SectionCardHeading } from '@/design-system/patterns';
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
  const [savingPwd, setSavingPwd] = useState(false);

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
    if (!currPwd || !newPwd || newPwd.length < 8) {
      toast.error('请填写当前密码及至少 8 位新密码');
      return;
    }
    setSavingPwd(true);
    try {
      await api.changePassword(currPwd, newPwd);
      setCurrPwd('');
      setNewPwd('');
      toast.success('管理员密码已更新');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '修改失败');
    } finally {
      setSavingPwd(false);
    }
  };

  return (
    <BlurFade duration={0.28} offset={4} blur="3px" className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="space-y-4 p-5">
          <SectionCardHeading
            title="当前连接与会话"
            subtitle="运行时自动从当前 URL 识别后台前缀"
            rightSlot={
              <Button type="button" variant="outline" size="xs" onClick={handleCheckConn}>
                <RefreshCw className={`size-3 ${loading ? 'animate-spin' : ''}`} />
                检测连接
              </Button>
            }
          />

          <div className="divide-y text-sm" style={{ borderColor: 'var(--ds-border-default)' }}>
            <div className="flex items-center justify-between py-2.5">
              <span style={{ color: 'var(--ds-text-muted)' }}>当前站点</span>
              <span className="font-medium">{window.location.origin}</span>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <span style={{ color: 'var(--ds-text-muted)' }}>后台前缀</span>
              <span className="font-medium tabular-nums">{maskAdminPrefix(detectAdminBase())}</span>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <span style={{ color: 'var(--ds-text-muted)' }}>管理员</span>
              <span className="font-medium">{session?.admin?.username || 'admin'}</span>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <span style={{ color: 'var(--ds-text-muted)' }}>会话到期</span>
              <span className="font-medium tabular-nums">{formatShortTime(session?.expires_at)}</span>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <span style={{ color: 'var(--ds-text-muted)' }}>SSE 推送</span>
              <span className="font-medium">{sseConnected ? '实时在线' : '等待重连'}</span>
            </div>
            {mailHost ? (
              <div className="flex items-center justify-between py-2.5">
                <span style={{ color: 'var(--ds-text-muted)' }}>MX 主机</span>
                <span className="font-medium">{mailHost}</span>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" asChild>
              <a href={api.getDocsUrl()} target="_blank" rel="noreferrer">
                <ExternalLink className="size-3.5" />
                OpenAPI / Swagger 文档
              </a>
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={() => logout()}>
              <LogOut className="size-3.5" />
              退出登录
            </Button>
          </div>
        </Card>

        <Card className="space-y-4 p-5">
          <SectionCardHeading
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
                新密码（至少 8 位）
              </label>
              <Input
                id="new-pwd"
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                autoComplete="new-password"
              />
            </div>
            <Button type="submit" disabled={savingPwd}>
              {savingPwd ? <Loader2 className="size-4 animate-spin" /> : null}
              保存新密码
            </Button>
          </form>
        </Card>
      </div>

      <Card className="p-5">
        <SectionCardHeading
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
    </BlurFade>
  );
}
