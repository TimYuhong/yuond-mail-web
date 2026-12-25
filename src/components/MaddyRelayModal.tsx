import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Copy, KeyRound, Loader2, Mail, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { SearchableSelect } from '@/design-system/patterns';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import type {
  MaddyRelayProvisionResponse,
  MaddyRelayVerificationCodeResponse,
} from '../lib/types';
import { StatusPill } from './MailBadges';

interface MaddyRelayModalProps {
  open: boolean;
  accountId: number;
  accountEmail?: string;
  onOpenChange: (open: boolean) => void;
  onBound: () => void;
}

type BusyAction = 'idle' | 'provision' | 'code' | 'bind';

const RESERVED_LOCAL_PARTS = new Set([
  'inbox',
  'postmaster',
  'root',
  'abuse',
  'mailer-daemon',
]);

function validateLocalPart(value: string): string {
  if (value.length < 2 || value.length > 32) {
    return '邮箱前缀长度需为 2–32 位';
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(value)) {
    return '邮箱前缀需以小写字母或数字开头，仅支持小写字母、数字、点、下划线和短横线';
  }
  if (value.includes('..')) {
    return '邮箱前缀不能包含连续的点';
  }
  if (value.endsWith('.')) {
    return '邮箱前缀不能以点结尾';
  }
  if (RESERVED_LOCAL_PARTS.has(value)) {
    return `邮箱前缀 ${value} 为系统保留名，请更换`;
  }
  return '';
}

function StepHeading({ step, title }: { step: number; title: string }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className="grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold tabular-nums"
        style={{
          backgroundColor: 'var(--ds-accent-teal-soft)',
          color: 'var(--ds-accent-teal)',
        }}
      >
        {step}
      </span>
      <h4 className="text-sm font-semibold" style={{ color: 'var(--ds-text-primary)' }}>
        {title}
      </h4>
    </div>
  );
}

export function MaddyRelayModal({
  open,
  accountId,
  accountEmail,
  onOpenChange,
  onBound,
}: MaddyRelayModalProps) {
  const { copyWithFeedback } = useAuth();

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  const [domains, setDomains] = useState<string[]>([]);
  const [domainsLoading, setDomainsLoading] = useState(false);
  const [domainsError, setDomainsError] = useState('');
  const [domain, setDomain] = useState('');
  const [localPart, setLocalPart] = useState(`hme${accountId}`);

  const [busyAction, setBusyAction] = useState<BusyAction>('idle');
  const [provisioned, setProvisioned] = useState<MaddyRelayProvisionResponse | null>(null);
  const [codeResult, setCodeResult] = useState<MaddyRelayVerificationCodeResponse | null>(null);

  const busy = busyAction !== 'idle';
  const alreadyBound = provisioned?.status === 'already_bound';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  const loadDomains = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setDomainsLoading(true);
    setDomainsError('');
    try {
      const res = await api.listDomains();
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const names = (Array.isArray(res.domains) ? res.domains : [])
        .filter((d) => d.in_maddy)
        .map((d) => d.domain)
        .filter(Boolean);
      setDomains(names);
      setDomain((prev) => (prev && names.includes(prev) ? prev : names[0] || ''));
      if (names.length === 0) {
        setDomainsError('未找到已接入本机的域名，请先在域名管理中完成接入');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setDomains([]);
      setDomainsError(err instanceof Error ? err.message : '加载本机域名失败');
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setDomainsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    reqSeqRef.current += 1;
    if (!open) {
      setBusyAction('idle');
      setProvisioned(null);
      setCodeResult(null);
      setDomainsLoading(false);
      return;
    }
    setLocalPart(`hme${accountId}`);
    setDomain('');
    setDomains([]);
    setDomainsLoading(false);
    setDomainsError('');
    setProvisioned(null);
    setCodeResult(null);
    setBusyAction('idle');
    void loadDomains();
  }, [open, accountId, loadDomains]);

  const clearRelayResults = () => {
    setProvisioned(null);
    setCodeResult(null);
  };

  const handleProvision = async () => {
    if (busy) return;
    if (!domain) {
      toast.error('请选择本机域名');
      return;
    }
    const prefix = localPart.trim();
    const validationError = validateLocalPart(prefix);
    if (validationError) {
      toast.error(validationError);
      return;
    }
    const seq = ++reqSeqRef.current;
    clearRelayResults();
    setBusyAction('provision');
    try {
      const res = await api.provisionMaddyRelay(accountId, domain, prefix);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setProvisioned(res);
      if (res.status === 'already_bound') {
        toast.info('该主号已绑定此本机 Maddy 转发地址，无需重复重置密码');
        onBound();
      } else {
        toast.success(`已创建 ${res.address}`);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : '创建独立收件箱失败');
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBusyAction('idle');
      }
    }
  };

  const handleFetchCode = async () => {
    if (busy) return;
    if (!provisioned?.address || alreadyBound) return;
    const seq = ++reqSeqRef.current;
    const expectedAddress = provisioned.address;
    const expectedVersion = provisioned.version;
    setBusyAction('code');
    try {
      const res = await api.getMaddyRelayVerificationCode(accountId, {
        address: expectedAddress,
        version: expectedVersion,
      });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      if (
        res.address &&
        res.address.trim().toLowerCase() !== expectedAddress.trim().toLowerCase()
      ) {
        toast.error('转发地址已变更，请重新创建或刷新后再试');
        return;
      }
      setCodeResult(res);
      if (res.found && res.code) {
        toast.success('已获取苹果验证码');
      } else {
        toast.info('暂未收到 Apple 验证邮件，请稍后再点一次刷新');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : '获取苹果验证码失败');
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBusyAction('idle');
      }
    }
  };

  const handleBind = async () => {
    if (busy) return;
    if (!provisioned?.address || alreadyBound) return;
    const seq = ++reqSeqRef.current;
    const address = provisioned.address;
    const version = provisioned.version;
    setBusyAction('bind');
    try {
      const res = await api.bindMaddyRelay(accountId, { address, version });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      if (res.bound !== true) {
        toast.error('切换未生效，请稍后重试');
        return;
      }
      toast.success(`已切换到本机 Maddy 转发（${res.address || address}）`);
      onBound();
      onOpenChange(false);
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : '切换 Maddy 转发失败');
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBusyAction('idle');
      }
    }
  };

  const relayAddress = provisioned?.address || codeResult?.address || '';
  const verifiedCode = codeResult?.found && codeResult.code ? codeResult.code : '';

  const mutedText = { color: 'var(--ds-text-muted)' };
  const surfaceBox = {
    backgroundColor: 'var(--ds-surface-soft)',
    borderColor: 'var(--ds-border-default)',
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Mail className="size-4" strokeWidth={1.7} style={{ color: 'var(--ds-accent-teal)' }} />
            接入本机 Maddy 转发
          </DialogTitle>
          <DialogDescription>
            将 {accountEmail || '当前 iCloud 主号'} 的隐藏邮箱转发到本机 Maddy 邮局，实时收信并保留所有历史邮件。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <section
            className="space-y-3 rounded-[var(--ds-radius-control)] border p-3.5"
            style={surfaceBox}
          >
            <StepHeading step={1} title="创建独立转发邮箱" />
            <p className="text-xs leading-relaxed" style={mutedText}>
              选择一个已接入本机的域名，生成仅用于承载 Apple 隐藏邮箱转发的独立收件箱。
            </p>

            {domainsLoading ? (
              <p className="flex items-center gap-1.5 text-xs" style={mutedText}>
                <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} />
                正在加载可用域名…
              </p>
            ) : (
              <>
                <SearchableSelect
                  label="本机域名"
                  options={domains.map((name) => ({ value: name, label: name }))}
                  value={domain}
                  onValueChange={(value: string) => {
                    setDomain(value);
                    clearRelayResults();
                  }}
                  placeholder="选择已接入本机的域名"
                  emptyText="没有匹配的域名"
                  disabled={domains.length === 0 || busy}
                />
                <div className="space-y-1.5">
                  <label
                    htmlFor="maddy-local-part"
                    className="text-xs font-medium"
                    style={{ color: 'var(--ds-text-subtle)' }}
                  >
                    邮箱前缀
                  </label>
                  <Input
                    id="maddy-local-part"
                    value={localPart}
                    onChange={(e) => {
                      setLocalPart(e.target.value);
                      clearRelayResults();
                    }}
                    placeholder={`hme${accountId}`}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                  <p className="text-[11px] leading-relaxed" style={mutedText}>
                    2–32 位，小写字母或数字开头，仅支持小写字母、数字、点、下划线和短横线。
                  </p>
                </div>
                {domainsError ? (
                  <p role="alert" className="text-xs" style={{ color: 'var(--ds-status-danger-text)' }}>
                    {domainsError}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleProvision}
                    disabled={busy || !domain}
                  >
                    {busyAction === 'provision' ? (
                      <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} />
                    ) : (
                      <CheckCircle2 className="size-3.5" strokeWidth={1.7} />
                    )}
                    创建独立收件箱
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void loadDomains()}
                    disabled={busy || domainsLoading}
                  >
                    <RefreshCw
                      className={`size-3.5 ${domainsLoading ? 'animate-spin' : ''}`}
                      strokeWidth={1.7}
                    />
                    刷新域名
                  </Button>
                </div>
              </>
            )}

            {provisioned?.address ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ds-radius-control)] border px-3 py-2"
                style={{
                  backgroundColor: alreadyBound
                    ? 'var(--ds-accent-blue-soft)'
                    : 'var(--ds-status-success-bg)',
                  borderColor: alreadyBound
                    ? 'var(--ds-accent-blue-soft)'
                    : 'var(--ds-status-success-border)',
                }}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="truncate text-xs font-semibold"
                      style={{
                        color: alreadyBound
                          ? 'var(--ds-accent-blue)'
                          : 'var(--ds-status-success-text)',
                        fontFamily: 'var(--ds-font-prose)',
                      }}
                    >
                      {provisioned.address}
                    </span>
                    <StatusPill tone={alreadyBound ? 'blue' : 'success'} bordered>
                      {alreadyBound ? '已绑定' : '已创建'}
                    </StatusPill>
                  </div>
                  {provisioned.imap_host ? (
                    <p className="mt-1 text-[11px] tabular-nums" style={mutedText}>
                      IMAP {provisioned.imap_host}:{provisioned.imap_port || 993}
                    </p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => void copyWithFeedback(provisioned.address, '转发地址已复制')}
                >
                  <Copy className="size-3.5" strokeWidth={1.7} />
                  复制地址
                </Button>
              </div>
            ) : null}

            {alreadyBound ? (
              <p
                role="status"
                className="rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs leading-relaxed"
                style={{
                  backgroundColor: 'var(--ds-accent-blue-soft)',
                  borderColor: 'var(--ds-accent-blue-soft)',
                  color: 'var(--ds-accent-blue)',
                }}
              >
                该主号已绑定此本机 Maddy 转发地址，无需重复重置密码。
              </p>
            ) : null}
          </section>

          <section
            className="space-y-3 rounded-[var(--ds-radius-control)] border p-3.5"
            style={surfaceBox}
          >
            <StepHeading step={2} title="手机 Apple 账号验证" />
            <p className="text-xs leading-relaxed" style={mutedText}>
              在 iPhone「设置 → Apple 账号 → 登录与安全性」中添加接收隐藏邮件的地址，向
              {relayAddress ? ` ${relayAddress} ` : '上方生成的转发邮箱'} 发送验证邮件，然后点击下方按钮拉取验证码。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleFetchCode}
                disabled={busy || !provisioned?.address || alreadyBound}
              >
                {busyAction === 'code' ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} />
                ) : (
                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                )}
                {codeResult ? '刷新苹果验证码' : '获取苹果验证码'}
              </Button>
              {alreadyBound ? (
                <span className="text-xs" style={mutedText}>
                  已绑定，无需重复验证
                </span>
              ) : !provisioned?.address ? (
                <span className="text-xs" style={mutedText}>
                  请先完成步骤 1 创建独立收件箱
                </span>
              ) : null}
            </div>

            {verifiedCode ? (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ds-radius-control)] border px-3 py-3"
                style={{
                  backgroundColor: 'var(--ds-surface-soft)',
                  borderColor: 'var(--ds-status-success-border)',
                }}
              >
                <div className="min-w-0">
                  <p
                    className="text-2xl font-semibold tracking-[0.18em] tabular-nums"
                    style={{ color: 'var(--ds-text-primary)' }}
                  >
                    {verifiedCode}
                  </p>
                  <p className="mt-1 text-[11px] tabular-nums" style={mutedText}>
                    {[codeResult?.subject, formatShortTime(codeResult?.received_at)]
                      .filter((x) => x && x !== '—')
                      .join(' · ') || '来自 Apple 的验证邮件'}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copyWithFeedback(verifiedCode, '验证码已复制')}
                >
                  <Copy className="size-3.5" strokeWidth={1.7} />
                  复制验证码
                </Button>
              </div>
            ) : codeResult ? (
              <p className="text-xs leading-relaxed" style={{ color: 'var(--ds-status-warning-text)' }}>
                暂未收到 Apple 验证邮件，请确认已在手机上完成发送，稍等片刻后再点一次刷新。
              </p>
            ) : null}
          </section>

          <section
            className="space-y-3 rounded-[var(--ds-radius-control)] border p-3.5"
            style={surfaceBox}
          >
            <StepHeading step={3} title="确认切换" />
            <p className="text-xs leading-relaxed" style={mutedText}>
              在 iPhone「iCloud → 隐藏邮件地址 → 转发至」勾选
              {relayAddress ? ` ${relayAddress} ` : '上方生成的转发地址'}
              ，然后点击下方按钮确认切换。切换后保留所有历史邮件，仅变更收件转发目的地。
            </p>
            <Button
              type="button"
              size="sm"
              onClick={handleBind}
              disabled={busy || !provisioned?.address || alreadyBound}
            >
              {busyAction === 'bind' ? (
                <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} />
              ) : (
                <CheckCircle2 className="size-3.5" strokeWidth={1.7} />
              )}
              确认切换到本机 Maddy
            </Button>
            {alreadyBound ? (
              <p className="text-xs leading-relaxed" style={mutedText}>
                该主号已绑定此本机 Maddy 转发地址，无需重复确认切换。
              </p>
            ) : null}
          </section>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={busyAction === 'bind'}
          >
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
