import { ReviewSummary } from './ReviewSummary';
import { startTask } from '../lib/tasks';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, KeyRound, Loader2, Mail } from 'lucide-react';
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
import { api } from '../lib/api';
import { formatShortTime, maskedRelayTarget } from '../lib/format';
import type {
  MaddyRelayProvisionResponse,
  MaddyRelayVerificationCodeResponse,
} from '../lib/types';
import { ConsoleRefresh } from './ConsoleRefresh';
import { InlineCopyButton } from './InlineCopyButton';
import { StatusPill } from './MailBadges';
import './account-modals.css';

interface MaddyRelayModalProps {
  open: boolean;
  accountId: number;
  accountEmail?: string;
  boundTarget?: string;
  onOpenChange: (open: boolean) => void;
  onBound: () => void;
}

type BusyAction = 'idle' | 'provision' | 'code' | 'bind';
type StepId = 1 | 2 | 3;

interface ActionError {
  scope: 'provision' | 'code' | 'bind';
  field?: 'prefix';
  message: string;
}

const STEP_TITLES: Record<StepId, string> = {
  1: '创建独立转发邮箱',
  2: '手机 Apple 账号验证',
  3: '确认切换',
};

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

export function MaddyRelayModal({
  open,
  accountId,
  accountEmail,
  boundTarget,
  onOpenChange,
  onBound,
}: MaddyRelayModalProps) {
  const [changing, setChanging] = useState(false);
  const showBinding = Boolean(boundTarget) && !changing;
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const actionLockRef = useRef(false);
  const domainRequest = useRef<AbortController | null>(null);

  const [domains, setDomains] = useState<string[]>([]);
  const domainOptions = useMemo(() => domains.map(name => ({ value: name, label: name })), [domains]);
  const [domainsLoading, setDomainsLoading] = useState(false);
  const [domainsError, setDomainsError] = useState('');
  const [domain, setDomain] = useState('');
  const [localPart, setLocalPart] = useState(`hme${accountId}`);

  const [busyAction, setBusyAction] = useState<BusyAction>('idle');
  const [provisioned, setProvisioned] = useState<MaddyRelayProvisionResponse | null>(null);
  const [codeResult, setCodeResult] = useState<MaddyRelayVerificationCodeResponse | null>(null);
  const [activeStep, setActiveStep] = useState<StepId>(1);
  const stepPanel = useRef<HTMLDivElement>(null);
  const previousStep = useRef(activeStep);
  const [actionError, setActionError] = useState<ActionError | null>(null);

  const busy = busyAction !== 'idle';
  const alreadyBound = provisioned?.status === 'already_bound';
  const hasProvision = Boolean(provisioned?.address);

  useLayoutEffect(() => {
    const changed = previousStep.current !== activeStep;
    previousStep.current = activeStep;
    // Step navigation replaces its own buttons. Focus the new instructions,
    // without activating an input or bringing up the mobile keyboard.
    if (open && changed) stepPanel.current?.focus();
  }, [activeStep, open]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  const loadDomains = useCallback(async () => {
    // Only cancel our directory subscription. A refresh must never invalidate
    // the active create / verify / bind transaction or another page's request.
    domainRequest.current?.abort();
    const request = new AbortController();
    domainRequest.current = request;
    setDomainsLoading(true);
    setDomainsError('');
    try {
      const res = await api.listDomains(request.signal);
      if (request.signal.aborted) return;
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
      if (request.signal.aborted) return;
      setDomains([]);
      setDomain('');
      setDomainsError(err instanceof Error ? err.message : '加载本机域名失败');
    } finally {
      if (domainRequest.current === request) {
        domainRequest.current = null;
        setDomainsLoading(false);
      }
    }
  }, []);

  useLayoutEffect(() => {
    reqSeqRef.current += 1;
    actionLockRef.current = false;
    if (!open) {
      setChanging(false);
      setBusyAction('idle');
      setProvisioned(null);
      setCodeResult(null);
      setActionError(null);
      setActiveStep(1);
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
    setActionError(null);
    setActiveStep(1);
    setBusyAction('idle');
    if (!showBinding) void loadDomains();
    return () => {
      domainRequest.current?.abort();
      domainRequest.current = null;
    };
  }, [open, accountId, loadDomains, showBinding]);

  const clearRelayResults = () => {
    setProvisioned(null);
    setCodeResult(null);
    setActionError(null);
    setActiveStep(1);
  };

  const handleProvision = async () => {
    if (busy || actionLockRef.current || domainRequest.current) return;
    if (!domain) {
      setActionError({ scope: 'provision', message: '请选择本机域名' });
      toast.error('请选择本机域名');
      return;
    }
    const prefix = localPart.trim();
    const validationError = validateLocalPart(prefix);
    if (validationError) {
      setActionError({ scope: 'provision', field: 'prefix', message: validationError });
      toast.error(validationError);
      window.setTimeout(() => {
        document.getElementById('maddy-local-part')?.focus();
      }, 0);
      return;
    }
    actionLockRef.current = true;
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
        setActiveStep(1);
      } else {
        toast.success(`已创建 ${res.address}`);
        if (res.address) setActiveStep(2);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const message = err instanceof Error ? err.message : '创建独立收件箱失败';
      setActionError({ scope: 'provision', message });
      toast.error(message);
    } finally {
      if (seq === reqSeqRef.current) actionLockRef.current = false;
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBusyAction('idle');
      }
    }
  };

  const handleFetchCode = async () => {
    if (busy || actionLockRef.current) return;
    if (!provisioned?.address || alreadyBound) return;
    actionLockRef.current = true;
    const seq = ++reqSeqRef.current;
    const expectedAddress = provisioned.address;
    const expectedVersion = provisioned.version;
    setActionError(null);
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
        const message = '转发地址已变更，请重新创建或刷新后再试';
        setActionError({ scope: 'code', message });
        toast.error(message);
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
      const message = err instanceof Error ? err.message : '获取苹果验证码失败';
      setActionError({ scope: 'code', message });
      toast.error(message);
    } finally {
      if (seq === reqSeqRef.current) actionLockRef.current = false;
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBusyAction('idle');
      }
    }
  };

  const handleBind = async () => {
    if (busy || actionLockRef.current) return;
    if (!provisioned?.address || alreadyBound) return;
    actionLockRef.current = true;
    const seq = ++reqSeqRef.current;
    const address = provisioned.address;
    const version = provisioned.version;
    setActionError(null);
    setBusyAction('bind');
    const update = startTask('切换 Maddy 转发', `主号 #${accountId}`);
    try {
      const res = await api.bindMaddyRelay(accountId, { address, version });
      update(res.bound === true ? { state: 'done', summary: '转发已切换' } : { state: 'verify', summary: '请核对当前绑定状态' });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      if (res.bound !== true) {
        const message = '切换未生效，请稍后重试';
        setActionError({ scope: 'bind', message });
        toast.error(message);
        return;
      }
      toast.success(`已切换到本机 Maddy 转发（${res.address || address}）`);
      onBound();
      onOpenChange(false);
    } catch (err) {
      update({ state: 'verify', summary: '请先在主号详情中核对绑定状态' });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const message = err instanceof Error ? err.message : '切换 Maddy 转发失败';
      setActionError({ scope: 'bind', message });
      toast.error(message);
    } finally {
      if (seq === reqSeqRef.current) actionLockRef.current = false;
      if (mountedRef.current && seq === reqSeqRef.current) {
        setBusyAction('idle');
      }
    }
  };

  const relayAddress = provisioned?.address || codeResult?.address || '';
  const verifiedCode = codeResult?.found && codeResult.code ? codeResult.code : '';
  const prefixInvalid = actionError?.scope === 'provision' && actionError.field === 'prefix';

  const mutedText = { color: 'var(--ds-text-muted)' };

  const stepMeta = (step: StepId): string => {
    if (step === 1) {
      if (!hasProvision) return '';
      return alreadyBound ? '已绑定' : '已创建';
    }
    if (step === 2) {
      if (verifiedCode) return '已取码';
      if (!hasProvision) return '';
      return alreadyBound ? '' : '取码可选';
    }
    return alreadyBound ? '已绑定' : '';
  };

  const canOpenStep = (step: StepId) => step === 1 || hasProvision;

  const openStep = (step: StepId) => {
    if (busyAction === 'bind' || !canOpenStep(step)) return;
    setActiveStep(step);
  };

  const handleDialogOpenChange = (next: boolean) => {
    if (!next && busyAction === 'bind') return;
    onOpenChange(next);
  };

  if (showBinding && boundTarget) {
    const target = maskedRelayTarget(boundTarget);
    return (
      <Dialog open={open} onOpenChange={handleDialogOpenChange}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>Maddy 转发设置</DialogTitle>
            <DialogDescription>当前主号已配置本机收件服务。</DialogDescription>
          </DialogHeader>
          <ReviewSummary label="转发目标" value={target}
            hint="绑定信息来自 IMAP 配置。请在收件箱确认实际收信情况。" />
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>关闭</Button>
            <Button onClick={() => setChanging(true)}>更换转发邮箱</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        showCloseButton={busyAction !== 'bind'}
        aria-busy={busy}
        className="sm:max-w-[540px]"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Mail
              className="size-4 shrink-0"
              strokeWidth={1.7}
              style={{ color: 'var(--ds-accent-teal)' }}
              aria-hidden="true"
            />
            接入本机 Maddy 转发
          </DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {accountEmail && (
              <bdi dir="ltr" className="mb-1 block font-medium text-[var(--op-text-1)]">{accountEmail}</bdi>
            )}
            将此主号的隐藏邮箱转发至本机 Maddy，实时收信并保留历史邮件。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {provisioned?.address ? (
            <div className="maddy-result-strip">
              <div className="maddy-result-main">
                <span className="maddy-result-label">
                  {alreadyBound ? '已绑定转发地址' : '已创建转发地址'}
                </span>
                <span className="maddy-result-address">{provisioned.address}</span>
                {provisioned.imap_host ? (
                  <span className="maddy-result-meta">
                    IMAP {provisioned.imap_host}:{provisioned.imap_port || 993}
                  </span>
                ) : null}
              </div>
              <div className="maddy-result-actions">
                <StatusPill tone={alreadyBound ? 'neutral' : 'success'} bordered>
                  {alreadyBound ? '已绑定' : '已创建'}
                </StatusPill>
                <InlineCopyButton
                  value={provisioned.address}
                  label="复制转发地址"
                  text="复制地址"
                />
              </div>
            </div>
          ) : null}

          {alreadyBound ? (
            <p className="maddy-bound-note" role="status">
              已绑定此转发地址，无需重复验证或切换。
            </p>
          ) : null}

          <nav className="maddy-stepper" aria-label="接入步骤">
            {([1, 2, 3] as StepId[]).map((step) => {
              const active = activeStep === step;
              const unlocked = canOpenStep(step) && busyAction !== 'bind';
              const meta = stepMeta(step);
              return (
                <button
                  key={step}
                  type="button"
                  className="maddy-step-trigger"
                  data-active={active ? 'true' : undefined}
                  data-done={step === 1 && hasProvision ? 'true' : undefined}
                  disabled={!unlocked}
                  aria-current={active ? 'step' : undefined}
                  aria-controls={active ? 'maddy-step-panel' : undefined}
                  onClick={() => openStep(step)}
                >
                  <span className="maddy-step-index" aria-hidden="true">
                    {step === 1 && hasProvision && !active ? (
                      <CheckCircle2 className="size-3.5" strokeWidth={1.7} />
                    ) : (
                      step
                    )}
                  </span>
                  <span className="maddy-step-title">{STEP_TITLES[step]}</span>
                  {meta ? (
                    <span className="maddy-step-meta" aria-hidden="true">
                      {meta}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div
            key={activeStep}
            ref={stepPanel}
            tabIndex={-1}
            id="maddy-step-panel"
            role="region"
            aria-label={`步骤 ${activeStep}：${STEP_TITLES[activeStep]}`}
            className="maddy-step-panel"
          >
            {activeStep === 1 ? (
              <>
                <p className="text-xs leading-relaxed" style={mutedText}>
                  选择本机域名并设置前缀，生成专用于 Apple 隐藏邮箱转发的收件箱。
                </p>

                <div className="maddy-domain-fields" aria-busy={domainsLoading}>
                  <SearchableSelect
                    className="op-searchable-select"
                    label="本机域名"
                    options={domainOptions}
                    value={domain}
                    onValueChange={(value: string) => {
                      setDomain(value);
                      clearRelayResults();
                    }}
                    placeholder={domainsLoading ? '正在加载可用域名…' : '选择已接入本机的域名'}
                    emptyText="没有匹配的域名"
                    disabled={domainsLoading || domains.length === 0 || busy}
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
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-required="true"
                      aria-invalid={prefixInvalid}
                      aria-describedby={
                        prefixInvalid
                          ? 'maddy-provision-error maddy-local-part-hint'
                          : 'maddy-local-part-hint'
                      }
                      disabled={busy}
                    />
                    <p id="maddy-local-part-hint" className="maddy-hint">
                      2–32 位，小写字母或数字开头，仅含小写字母、数字及 . _ -。
                    </p>
                  </div>
                  {domainsError ? (
                    <p role="alert" className="maddy-error">
                      {domainsError}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={handleProvision}
                      disabled={busy || domainsLoading || !domain}
                    >
                      {busyAction === 'provision' ? (
                        <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} aria-hidden="true" />
                      ) : (
                        <CheckCircle2 className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
                      )}
                      {busyAction === 'provision' ? '正在创建…' : '创建独立收件箱'}
                    </Button>
                    <ConsoleRefresh label="刷新域名" text={domainsLoading ? '加载中…' : domainsError ? '重新加载' : '刷新域名'} size="sm"
                      busy={domainsLoading} disabled={busy || domainsLoading} onClick={() => void loadDomains()} />
                  </div>
                </div>

                {actionError?.scope === 'provision' ? (
                  <p id="maddy-provision-error" role="alert" className="maddy-error">
                    {actionError.message}
                  </p>
                ) : null}

                {hasProvision && !alreadyBound ? (
                  <div className="maddy-step-nav">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setActiveStep(2)}
                    >
                      下一步：手机 Apple 账号验证
                    </Button>
                  </div>
                ) : null}
              </>
            ) : null}

            {activeStep === 2 ? (
              <>
                <p className="text-xs leading-relaxed [overflow-wrap:anywhere]" style={mutedText}>
                  在 iPhone「设置 → Apple 账号 → 登录与安全性」添加
                  {relayAddress ? ` ${relayAddress} ` : '步骤 1 生成的地址'}
                  并发送验证邮件，随后可拉取验证码。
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
                      <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} aria-hidden="true" />
                    ) : (
                      <KeyRound className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
                    )}
                    {busyAction === 'code' ? '正在获取…' : codeResult ? '刷新苹果验证码' : '获取苹果验证码'}
                  </Button>
                  {alreadyBound ? (
                    <span className="text-xs" style={mutedText}>
                      已绑定，无需重复验证
                    </span>
                  ) : null}
                </div>

                {actionError?.scope === 'code' ? (
                  <p role="alert" className="maddy-error">
                    {actionError.message}
                  </p>
                ) : null}

                {verifiedCode ? (
                  <div className="maddy-code-box">
                    <div className="min-w-0">
                      <p className="maddy-code-value">{verifiedCode}</p>
                      <p className="maddy-code-meta">
                        {[codeResult?.subject, formatShortTime(codeResult?.received_at)]
                          .filter((x) => x && x !== '—')
                          .join(' · ') || '来自 Apple 的验证邮件'}
                      </p>
                    </div>
                    <InlineCopyButton
                      value={verifiedCode}
                      label="复制验证码"
                      text="复制验证码"
                    />
                  </div>
                ) : codeResult ? (
                  <p
                    className="text-xs leading-relaxed"
                    style={{ color: 'var(--ds-status-warning-text)' }}
                  >
                    暂未收到验证邮件，请确认手机已发送后稍等再刷新。
                  </p>
                ) : null}

                <p className="maddy-hint">
                  取码仅供 iPhone 验证使用，不代表已绑定；已在手机验证可直接下一步。
                </p>

                <div className="maddy-step-nav">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setActiveStep(1)}
                  >
                    回看步骤 1
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setActiveStep(3)}
                    disabled={alreadyBound}
                  >
                    下一步：确认切换
                  </Button>
                </div>
              </>
            ) : null}

            {activeStep === 3 ? (
              <>
                <p className="text-xs leading-relaxed [overflow-wrap:anywhere]" style={mutedText}>
                  在 iPhone「iCloud → 隐藏邮件地址 → 转发至」勾选
                  {relayAddress ? ` ${relayAddress} ` : '步骤 1 生成的地址'}
                  ，再点下方按钮确认切换（仅改转发目的地，保留历史邮件）。
                </p>

                {verifiedCode ? (
                  <div className="maddy-inline-code">
                    <span>已获取验证码</span>
                    <strong>{verifiedCode}</strong>
                    <InlineCopyButton
                      value={verifiedCode}
                      label="复制验证码"
                      text="复制验证码"
                    />
                  </div>
                ) : null}

                <div className="maddy-step-nav">
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleBind}
                    disabled={busy || !provisioned?.address || alreadyBound}
                  >
                    {busyAction === 'bind' ? (
                      <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
                    )}
                    {busyAction === 'bind' ? '正在切换…' : '确认切换到本机 Maddy'}
                  </Button>
                </div>

                {actionError?.scope === 'bind' ? (
                  <p role="alert" className="maddy-error">
                    {actionError.message}
                  </p>
                ) : null}

                {alreadyBound ? (
                  <p className="text-xs leading-relaxed" style={mutedText}>
                    已绑定此转发地址，无需重复切换。
                  </p>
                ) : null}

                <div className="maddy-step-nav">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busyAction === 'bind'}
                    onClick={() => openStep(2)}
                  >
                    回看步骤 2
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busyAction === 'bind'}
                    onClick={() => openStep(1)}
                  >
                    回看步骤 1
                  </Button>
                </div>
              </>
            ) : null}
          </div>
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
