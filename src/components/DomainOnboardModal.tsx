import { ListHoverPill } from '@/components/ListHoverPill';
import { startTask } from '../lib/tasks';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Globe, Loader2, RefreshCw, Search } from 'lucide-react';
import { useModalSubmit } from './useModalSubmit';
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
import { api } from '../lib/api';
import type { DomainCreateResponse, MxRecord } from '../lib/types';
import './account-modals.css';

interface DomainOnboardModalProps {
  open: boolean;
  mailHost?: string;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}

type Tone = 'neutral' | 'ok' | 'warn' | 'err';

interface MxState {
  tone: 'neutral' | 'ok' | 'warn';
  message: string;
}

function formatRecords(records?: MxRecord[] | null): string {
  const list = Array.isArray(records) ? records : [];
  return list.map((r) => `${r.priority} ${r.exchange}`).join(', ') || '无记录';
}

function interpretMx({
  mxOk,
  mxStatus,
  records,
  expected,
  error,
}: {
  mxOk: boolean;
  mxStatus: string;
  records?: MxRecord[] | null;
  expected?: string;
  error?: string;
}): { tone: 'ok' | 'warn'; message: string } {
  const list = formatRecords(records);
  const expectedText = expected?.trim();
  const target = expectedText ? `指向 ${expectedText}` : '指向本机邮局';
  if (mxStatus === 'shared_priority') {
    return {
      tone: 'warn',
      message: `MX 记录待确认：与其他记录共享优先级（${list}）`,
    };
  }
  if (mxStatus === 'backup_only') {
    return {
      tone: 'warn',
      message: `MX 记录待确认：仅检测到备用优先级（${list}）`,
    };
  }
  if (mxOk) {
    return {
      tone: 'ok',
      message: `MX 已${target}（${list}）`,
    };
  }
  if (mxStatus === 'primary_ok') {
    return {
      tone: 'warn',
      message: `MX 状态待确认（当前：${list}）`,
    };
  }
  const reason = error?.trim();
  return {
    tone: 'warn',
    message: reason
      ? `MX 查询异常：${reason}（当前：${list}）`
      : expectedText
        ? `MX 待确认：未检测到指向 ${expectedText} 的 MX（当前：${list}）`
        : `MX 待确认：未检测到指向本机邮局的 MX（当前：${list}）`,
  };
}

export function DomainOnboardModal({
  open,
  mailHost,
  onOpenChange,
  onSuccess,
}: DomainOnboardModalProps) {
  const [domain, setDomain] = useState('');
  const [name, setName] = useState('');
  const [checking, setChecking] = useState(false);
  const mxSequence = useRef(0);
  const { submitting, begin, handleOpenChange } = useModalSubmit(open, undefined, onOpenChange);
  const [mxResult, setMxResult] = useState<MxState | null>(null);
  const [createResult, setCreateResult] = useState<DomainCreateResponse | null>(null);
  const [createError, setCreateError] = useState('');
  const [domainInvalid, setDomainInvalid] = useState(false);
  const checkButtonRef = useRef<HTMLButtonElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);

  const resourcesReady = Boolean(createResult?.maddy_ok && createResult?.account_ok);

  useLayoutEffect(() => {
    if (open) {
      setDomain('');
      setName('');
      setChecking(false);
      setMxResult(null);
      setCreateResult(null);
      setCreateError('');
      setDomainInvalid(false);
    }
    return () => {
      mxSequence.current++;
    };
  }, [open]);

  useEffect(() => {
    if (!open || !resourcesReady) return;
    const timer = window.setTimeout(() => doneButtonRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open, resourcesReady]);

  const invalidateMx = () => {
    mxSequence.current++;
    setChecking(false);
  };

  const validateDomain = () => {
    const dom = domain.trim();
    if (!dom) {
      setDomainInvalid(true);
      setMxResult(null);
      document.getElementById('onboard-domain')?.focus();
      return;
    }
    setDomainInvalid(false);
    return dom;
  };

  const handleCheckMx = async () => {
    if (!open || submitting || checking) return;
    const dom = validateDomain();
    if (!dom) return;
    const sequence = ++mxSequence.current;
    setChecking(true);
    setMxResult({ tone: 'neutral', message: '正在检测 MX…' });
    const update = startTask('检测 MX', dom);
    try {
      const res = await api.checkDomainMx(dom);
      const result = interpretMx({
        mxOk: res.mx_ok,
        mxStatus: res.mx_status,
        records: res.records,
        expected: res.expected || mailHost,
        error: res.error,
      });
      update(result.tone === 'ok'
        ? { state: 'done', summary: 'MX 检测通过' }
        : { state: 'verify', summary: '请核对域名的 MX 记录及目标主机' });
      if (sequence !== mxSequence.current) return;
      setMxResult(result);
    } catch (err) {
      update({ state: 'failed', summary: '查询失败，请稍后重新检测' });
      if (sequence !== mxSequence.current) return;
      setMxResult({
        tone: 'warn',
        message: `MX 查询异常：${err instanceof Error ? err.message : '未知错误'}`,
      });
    } finally {
      if (sequence === mxSequence.current) {
        setChecking(false);
        // The user may already be typing the display name when MX resolves.
        window.setTimeout(() => {
          if (sequence === mxSequence.current && document.activeElement === document.body) {
            checkButtonRef.current?.focus({ preventScroll: true });
          }
        }, 0);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!open || submitting || resourcesReady) return;
    const dom = validateDomain();
    if (!dom) return;
    invalidateMx();
    const attempt = begin();
    if (!attempt) return;
    setCreateError('');
    setCreateResult(null);
    try {
      const res = await api.createDomain(dom, name.trim());
      if (!attempt.current()) return;
      setCreateResult(res);
      setMxResult(
        interpretMx({
          mxOk: res.mx_ok,
          mxStatus: res.mx_status,
          records: res.mx_records,
          expected: mailHost,
        })
      );
      if (res.ok || res.maddy_ok || res.account_ok || res.already_existed || res.account_id) {
        onSuccess();
      }
      if (!(res.maddy_ok && res.account_ok)) {
        window.setTimeout(() => submitButtonRef.current?.focus(), 0);
      }
    } catch (err) {
      if (!attempt.current()) return;
      setCreateError(`接入失败：${err instanceof Error ? err.message : '未知错误'}`);
      window.setTimeout(() => submitButtonRef.current?.focus(), 0);
    } finally {
      attempt.finish();
    }
  };

  const completed = Boolean(createResult?.ok && resourcesReady);

  const renderRow = (
    key: string,
    label: string,
    detail: string,
    tone: Tone,
    loading = false
  ) => (
    <li key={key} className="domain-check-row" data-tone={tone}>
      <span className="domain-check-icon" aria-hidden="true">
        {loading ? (
          <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} />
        ) : tone === 'ok' ? (
          <CheckCircle2 className="size-3.5" strokeWidth={1.7} />
        ) : tone === 'neutral' ? (
          <span className="size-1.5 rounded-full" style={{ backgroundColor: 'var(--op-text-3)' }} />
        ) : (
          <AlertTriangle className="size-3.5" strokeWidth={1.7} />
        )}
      </span>
      <div className="domain-check-body">
        <span className="domain-check-label">{label}</span>
        <span className="domain-check-detail">{detail}</span>
      </div>
    </li>
  );

  const rows: React.ReactNode[] = [];
  if (submitting && !createResult) {
    rows.push(
      renderRow('mailbox', 'Maddy 中转箱', '正在配置…', 'neutral', true),
      renderRow('account', '主号', '正在创建…', 'neutral', true)
    );
  }
  if (createError) {
    rows.push(renderRow('error', '接入请求', createError, 'err'));
  }
  if (createResult) {
    rows.push(
      renderRow(
        'mailbox',
        'Maddy 中转箱',
        createResult.maddy_ok
          ? `${createResult.already_existed ? '已存在' : '已配置'}${
              createResult.mailbox ? `（${createResult.mailbox}）` : ''
            }`
          : '未确认',
        createResult.maddy_ok ? 'ok' : 'err'
      ),
      renderRow(
        'account',
        '主号',
        createResult.account_ok
          ? createResult.already_existed
            ? '已存在'
            : '已创建'
          : '未确认',
        createResult.account_ok ? 'ok' : 'err'
      )
    );
  }
  if (mxResult) {
    rows.push(
      renderRow(
        'mx',
        'MX 记录',
        mxResult.message,
        mxResult.tone,
        mxResult.tone === 'neutral'
      )
    );
  }
  if (createResult) {
    rows.push(
      renderRow(
        'listener',
        '实时监听',
        createResult.idle_triggered
          ? '已请求启动监听'
          : '实时监听待确认，请到主号页刷新',
        'warn'
      )
    );
  }

  const describedBy = rows.length > 0 ? 'domain-status' : undefined;
  const mxConfirmed = !checking && mxResult?.tone === 'ok';
  const mxPendingNote = createResult?.already_existed
    ? '请核对 DNS 后重新检测 MX，无需重复创建。'
    : '主号已创建，请核对 DNS 后重新检测 MX。';

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!submitting}
        aria-busy={submitting}
        className="sm:max-w-[480px]"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Globe
              className="size-4 shrink-0"
              strokeWidth={1.7}
              style={{ color: 'var(--ds-accent-teal)' }}
              aria-hidden="true"
            />
            接入域名
          </DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            为域名创建 Maddy 中转箱与主号。
            {mailHost ? ` 请将 MX 指向 ${mailHost}。` : ''}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} noValidate>
          <fieldset disabled={submitting} className="min-w-0 space-y-3">
            {!resourcesReady ? (
              <>
                <div className="space-y-1.5">
                  <label
                    htmlFor="onboard-domain"
                    className="text-xs font-medium"
                    style={{ color: 'var(--ds-text-subtle)' }}
                  >
                    域名
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      id="onboard-domain"
                      className="min-w-0 flex-[1_1_130px]"
                      inputMode="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      autoComplete="off"
                      spellCheck={false}
                      value={domain}
                      onChange={(e) => {
                        invalidateMx();
                        setDomain(e.target.value);
                        setDomainInvalid(false);
                        if (!submitting) {
                          setMxResult(null);
                          setCreateResult(null);
                          setCreateError('');
                        }
                      }}
                      placeholder="example.com"
                      required
                      aria-required="true"
                      aria-invalid={domainInvalid}
                      aria-describedby={domainInvalid ? 'domain-required' : describedBy}
                    />
                    <Button
                      ref={checkButtonRef}
                      type="button"
                      variant="outline"
                      className="flex-auto sm:flex-none"
                      onClick={handleCheckMx}
                      aria-busy={checking}
                      disabled={checking || submitting}
                    >
                      {checking ? (
                        <Loader2 className="size-4 animate-spin" strokeWidth={1.7} aria-hidden="true" />
                      ) : mxResult ? (
                        <RefreshCw className="size-4" strokeWidth={1.7} aria-hidden="true" />
                      ) : (
                        <Search className="size-4" strokeWidth={1.7} aria-hidden="true" />
                      )}
                      {checking ? '检测中…' : mxResult ? '重新检测 MX' : '检测 MX'}
                    </Button>
                  </div>
                  {domainInvalid && <p id="domain-required" role="alert" className="text-xs text-[var(--ds-status-danger-text)]">请输入域名，例如 example.com</p>}
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="onboard-name"
                    className="text-xs font-medium"
                    style={{ color: 'var(--ds-text-subtle)' }}
                  >
                    显示备注（可选）
                  </label>
                  <Input
                    id="onboard-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="默认使用域名本身"
                  />
                </div>
              </>
            ) : null}

            {rows.length > 0 ? (
              <div
                id="domain-status"
                role="status"
                aria-live="polite"
                className="domain-check-panel console-lift"
              >
                <ul className="domain-checklist" aria-busy={submitting || checking}>
                  {rows}
                  <ListHoverPill tag="li" selector=".domain-check-row" />
                </ul>
                {createResult?.already_existed ? (
                  <p className="domain-check-note">该域名与主号已存在，未重复创建。</p>
                ) : null}
                {resourcesReady ? (
                  <p className="domain-check-note">
                    {!mxConfirmed
                      ? mxPendingNote
                      : completed
                        ? createResult?.idle_triggered
                          ? '配置完成，可在主号列表查看监听状态。'
                          : '配置完成，实时监听待确认，请到主号页刷新查看。'
                        : '资源已创建，请在主号列表确认状态。'}
                  </p>
                ) : createResult ? (
                  <p className="domain-check-note">接入未完成，请重试。</p>
                ) : null}
                {resourcesReady ? (
                  <div className="domain-check-actions">
                    <Button
                      ref={checkButtonRef}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleCheckMx}
                      disabled={checking || submitting}
                    >
                      {checking ? (
                        <Loader2 className="size-3.5 animate-spin" strokeWidth={1.7} aria-hidden="true" />
                      ) : (
                        <RefreshCw className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
                      )}
                      {checking ? '检测中…' : '重新检测 MX'}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <DialogFooter>
              {resourcesReady ? (
                <Button
                  ref={doneButtonRef}
                  type="button"
                  onClick={() => handleOpenChange(false)}
                >
                  完成
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => handleOpenChange(false)}
                    disabled={submitting}
                  >
                    取消
                  </Button>
                  <Button ref={submitButtonRef} type="submit" disabled={submitting}>
                    {submitting ? (
                      <Loader2 className="size-4 animate-spin" strokeWidth={1.7} aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="size-4" strokeWidth={1.7} aria-hidden="true" />
                    )}
                    {submitting
                      ? '正在接入…'
                      : createResult || createError
                        ? '重试接入'
                        : '接入域名'}
                  </Button>
                </>
              )}
            </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
