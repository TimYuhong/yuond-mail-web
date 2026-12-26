import React, { useLayoutEffect, useRef, useState } from 'react';
import { CheckCircle2, Globe, Loader2, Search } from 'lucide-react';
import { toast } from 'sonner';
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

interface DomainOnboardModalProps {
  open: boolean;
  mailHost?: string;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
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
  const [statusMsg, setStatusMsg] = useState('');
  const [statusTone, setStatusTone] = useState<'neutral' | 'ok' | 'warn' | 'err'>('neutral');

  useLayoutEffect(() => {
    if (open) {
      setDomain('');
      setName('');
      setChecking(false);
      setStatusMsg('');
      setStatusTone('neutral');
    }
    return () => {
      mxSequence.current++;
    };
  }, [open]);

  const invalidateMx = () => {
    mxSequence.current++;
    setChecking(false);
  };

  const handleCheckMx = async () => {
    if (!open || submitting || checking) return;
    const dom = domain.trim();
    if (!dom) {
      setStatusTone('err');
      setStatusMsg('请先输入域名');
      return;
    }
    const sequence = ++mxSequence.current;
    setChecking(true);
    setStatusTone('neutral');
    setStatusMsg('正在检测 MX 解析…');
    try {
      const res = await api.checkDomainMx(dom);
      if (sequence !== mxSequence.current) return;
      const recs = res.records.map((r) => `${r.priority} ${r.exchange}`).join(', ') || '无记录';
      if (res.mx_status === 'primary_ok') {
        setStatusTone('ok');
        setStatusMsg(`MX 主优先级已指向 ${res.expected}（${recs}）`);
      } else if (res.mx_status === 'shared_priority') {
        setStatusTone('warn');
        setStatusMsg(`与其他 MX 共享优先级（${recs}），可能分流收信`);
      } else if (res.mx_status === 'backup_only') {
        setStatusTone('warn');
        setStatusMsg(`仅作备用 MX（${recs}），优先级偏低可能漏收`);
      } else {
        setStatusTone('err');
        setStatusMsg(`未检测到指向 ${res.expected} 的 MX（当前：${recs}）`);
      }
    } catch (err) {
      if (sequence !== mxSequence.current) return;
      setStatusTone('err');
      setStatusMsg(`检测失败：${err instanceof Error ? err.message : '未知错误'}`);
    } finally {
      if (sequence === mxSequence.current) setChecking(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!open || submitting) return;
    invalidateMx();
    const dom = domain.trim();
    if (!dom) {
      setStatusTone('err');
      setStatusMsg('请先输入域名');
      return;
    }
    const attempt = begin();
    if (!attempt) return;
    setStatusTone('neutral');
    setStatusMsg('正在配置 Maddy 中转箱并自动创建主号…');
    try {
      const res = await api.createDomain(dom, name.trim());
      if (!attempt.current()) return;
      if (res.ok && res.maddy_ok && res.account_ok) {
        toast.success(`已接入 ${res.mailbox}`);
        onSuccess();
        onOpenChange(false);
      } else {
        setStatusTone('warn');
        setStatusMsg(`接入未完成：中转箱${res.maddy_ok ? "已配置" : "未确认"}，主号${res.account_ok ? "已创建" : "未确认"}（${res.mailbox}）`);
      }
    } catch (err) {
      if (!attempt.current()) return;
      setStatusTone('err');
      setStatusMsg(`接入失败：${err instanceof Error ? err.message : '未知错误'}`);
    } finally {
      attempt.finish();
    }
  };

  const toneStyle: Record<string, React.CSSProperties> = {
    neutral: {
      backgroundColor: 'var(--ds-surface-soft)',
      borderColor: 'var(--ds-border-default)',
      color: 'var(--ds-text-subtle)',
    },
    ok: {
      backgroundColor: 'var(--ds-status-success-bg)',
      borderColor: 'var(--ds-status-success-border)',
      color: 'var(--ds-status-success-text)',
    },
    warn: {
      backgroundColor: 'var(--ds-status-warning-bg)',
      borderColor: 'var(--ds-status-warning-border)',
      color: 'var(--ds-status-warning-text)',
    },
    err: {
      backgroundColor: 'var(--ds-status-danger-soft)',
      borderColor: 'var(--ds-status-danger-border)',
      color: 'var(--ds-status-danger-text)',
    },
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={!submitting} aria-busy={submitting} className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Globe className="size-4" strokeWidth={1.7} style={{ color: 'var(--ds-accent-teal)' }} />
            一键接入自定义域名
          </DialogTitle>
          <DialogDescription>
            自动创建 Maddy 中转箱与主号，并即时接入 IMAP IDLE 实时监听。
            {mailHost ? ` 请先确保 MX 指向 ${mailHost}。` : ''}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit}>
          <fieldset disabled={submitting} className="min-w-0 space-y-3.5">
          <div className="space-y-1.5">
            <label
              htmlFor="onboard-domain"
              className="text-xs font-medium"
              style={{ color: 'var(--ds-text-subtle)' }}
            >
              域名
            </label>
            <div className="flex gap-2">
              <Input
                id="onboard-domain"
                value={domain}
                onChange={(e) => {
                  invalidateMx();
                  setDomain(e.target.value);
                  if (!submitting) {
                    setStatusTone('neutral');
                    setStatusMsg('');
                  }
                }}
                placeholder="example.com"
                required
                aria-describedby={statusMsg ? 'domain-status' : undefined}
              />
              <Button
                type="button"
                variant="outline"
                onClick={handleCheckMx}
                disabled={checking || submitting}
              >
                {checking ? (
                  <Loader2 className="size-4 animate-spin" strokeWidth={1.7} />
                ) : (
                  <Search className="size-4" strokeWidth={1.7} />
                )}
                测 MX
              </Button>
            </div>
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

          {statusMsg ? (
            <div
              id="domain-status"
              role="status"
              aria-live="polite"
              className="rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs leading-relaxed"
              style={toneStyle[statusTone]}
            >
              {statusMsg}
            </div>
          ) : null}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={submitting}
            >
              取消
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? (
                <Loader2 className="size-4 animate-spin" strokeWidth={1.7} />
              ) : (
                <CheckCircle2 className="size-4" strokeWidth={1.7} />
              )}
              {submitting ? '正在接入…' : '立即接入'}
            </Button>
          </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
