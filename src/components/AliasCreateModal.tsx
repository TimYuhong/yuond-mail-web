import { useNavigate } from 'react-router-dom';
import { useRandomCount } from '../lib/tasks';
import React, { useLayoutEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SearchableSelect } from '@/design-system/patterns';
import { api } from '../lib/api';
import { formatAccountDisplay, isCustomAccount, parseStrictPositiveInt } from '../lib/format';
import type { Account } from '../lib/types';

type AliasCreateModalProps = {
  open: boolean;
  accounts: Account[];
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
} & (
  | { defaultAccountId?: number | null; fixedAccountId?: never }
  | { fixedAccountId: number; defaultAccountId?: never }
);

export function AliasCreateModal({
  open,
  accounts,
  defaultAccountId,
  fixedAccountId,
  onOpenChange,
  onSuccess,
}: AliasCreateModalProps) {
  const navigate = useNavigate();
  const [accountId, setAccountId] = useState<string>('');
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [review, setReview] = useState(false);
  const [mode, setMode] = useState<'single' | 'random'>('single');
  const { submitting, begin, handleOpenChange } = useModalSubmit(open, `${fixedAccountId}:${defaultAccountId}`, onOpenChange);
  const [invalidField, setInvalidField] = useState<'address' | 'count' | ''>('');
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (!open) return;
    setAddress('');
    setLabel('');
    setReview(false);
    setMode('single');
    setInvalidField('');
    setError('');
    const initialId = fixedAccountId ?? defaultAccountId;
    if (initialId != null) {
      setAccountId(String(initialId));
    } else if (accounts.length > 0) {
      setAccountId((prev) => prev || String(accounts[0].id));
    } else {
      setAccountId('');
    }
    // Intentionally omit `accounts` so parent re-renders never wipe typed inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultAccountId, fixedAccountId]);

  const selectedId = fixedAccountId === undefined ? accountId : String(fixedAccountId);
  const [randomCount, setRandomCount] = useRandomCount(selectedId);
  const amount = parseStrictPositiveInt(randomCount, 1, 1000);
  useLayoutEffect(() => setReview(false), [mode, selectedId, randomCount]);
  const selectedAccount = accounts.find((a) => String(a.id) === selectedId) || null;
  const allowRandom = selectedAccount ? isCustomAccount(selectedAccount) : false;

  const submitLabel = mode !== 'random' || !allowRandom
    ? '创建'
    : amount ? `${review ? '确认生成' : '核对'} ${amount} 个邮箱` : '核对数量';

  const focusField = (id: string) => {
    window.setTimeout(() => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (!el || el.disabled) return;
      el.focus();
    }, 0);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAccount) {
      setInvalidField('');
      setError('请选择所属主号');
      return;
    }
    const attempt = begin();
    if (!attempt) return;
    setInvalidField('');
    setError('');
    try {
      if (mode === 'random' && allowRandom) {
        const count = parseStrictPositiveInt(randomCount, 1, 1000);
        if (count === null) {
          setInvalidField('count');
          setError('数量请输入 1 到 1000 之间的整数');
          focusField('alias-count');
          return;
        }
        if (!review) {
          setReview(true);
          return;
        }
        setReview(false);
        const created = await api.createRandomAliases(selectedAccount.id, count);
        if (!attempt.current()) return;
        toast.success(`已生成 ${created} 个邮箱`, {
          action: { label: '查看任务', onClick: () => navigate('/tasks') },
        });
      } else {
        if (!address.trim() || e.currentTarget.querySelector<HTMLInputElement>('#alias-addr')?.validity.typeMismatch) {
          setInvalidField('address');
          setError('请输入完整的邮箱地址');
          focusField('alias-addr');
          return;
        }
        await api.createAlias(selectedAccount.id, address.trim(), label.trim());
        if (!attempt.current()) return;
        toast.success('已创建隐私邮箱');
      }
      onSuccess();
      onOpenChange(false);
    } catch (err) {
      if (!attempt.current()) return;
      setError(err instanceof Error ? err.message : '创建失败');
    } finally {
      attempt.finish();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={!submitting} aria-busy={submitting} className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>新建隐私邮箱</DialogTitle>
          <DialogDescription>
            {fixedAccountId !== undefined && !allowRandom
              ? '为当前主号添加指定隐私邮箱地址。'
              : '输入邮箱地址。自建域名还支持批量随机生成。'}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} noValidate>
          <fieldset disabled={submitting} className="min-w-0 space-y-4">
          {fixedAccountId === undefined ? (
            <SearchableSelect
              className="op-searchable-select"
              label="所属主号"
              options={accounts.map((a) => ({
                value: String(a.id),
                label: formatAccountDisplay(a),
              }))}
              value={accountId}
              onValueChange={(val: string) => {
                setAccountId(val);
                setInvalidField('');
                setError('');
              }}
              placeholder="选择所属主号…"
              disabled={accounts.length === 0 || submitting}
            />
          ) : null}

          <Tabs
            value={allowRandom ? mode : 'single'}
            onValueChange={(v) => {
              setMode(v as 'single' | 'random');
              setInvalidField('');
              setError('');
            }}
          >
            {allowRandom ? (
              <TabsList className="w-full">
                <TabsTrigger value="single" className="flex-1">
                  手动创建
                </TabsTrigger>
                <TabsTrigger value="random" className="flex-1">
                  批量随机生成
                </TabsTrigger>
              </TabsList>
            ) : null}

            <TabsContent value="single" className="space-y-3 pt-2">
              <div className="space-y-1.5">
                <label htmlFor="alias-addr" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                  邮箱地址
                </label>
                <Input
                  id="alias-addr"
                  type="email"
                  required
                  aria-required="true"
                  aria-invalid={invalidField === 'address'}
                  aria-describedby={invalidField === 'address' ? 'alias-error' : undefined}
                  value={address}
                  onChange={(e) => {
                    setAddress(e.target.value);
                    if (invalidField === 'address') {
                      setInvalidField('');
                      setError('');
                    }
                  }}
                  placeholder={
                    selectedAccount?.email_suffix
                      ? `name@${selectedAccount.email_suffix.replace(/^@/, '')}`
                      : 'name@example.com'
                  }
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="alias-label" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                  备注标签（可选）
                </label>
                <Input
                  id="alias-label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="例如：测试注册"
                  maxLength={100}
                />
              </div>
            </TabsContent>

            {allowRandom ? (
              <TabsContent value="random" className="space-y-3 pt-2">
                <div className="space-y-1.5">
                  <label htmlFor="alias-count" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                    生成数量（1 - 1000）
                  </label>
                  <Input
                    id="alias-count"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={1000}
                    required
                    aria-required="true"
                    aria-invalid={invalidField === 'count'}
                    aria-describedby={invalidField === 'count' ? 'alias-error' : undefined}
                    value={randomCount}
                    onChange={(e) => {
                      setRandomCount(e.target.value);
                      if (invalidField === 'count') {
                        setInvalidField('');
                        setError('');
                      }
                    }}
                    className="tabular-nums"
                  />
                </div>
                {review && selectedAccount && (
                  <div className="op-card-recessed grid gap-1 p-3 text-xs leading-relaxed text-[var(--op-text-2)] [overflow-wrap:anywhere]" role="status">
                    <strong className="text-[13px] font-semibold text-[var(--op-text-1)]">主号 #{selectedAccount.id} · {amount} 个邮箱</strong>
                    后缀 @{(selectedAccount.email_suffix || selectedAccount.email).replace(/^.*@/, '')}
                    <span>提交后由服务器分配地址，可在任务中心查看结果。</span>
                  </div>
                )}
              </TabsContent>
            ) : null}
          </Tabs>

          {error ? (
            <p
              id="alias-error"
              role="alert"
              className="text-xs font-medium [overflow-wrap:anywhere]"
              style={{ color: 'var(--ds-status-danger-text)' }}
            >
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={submitting}
            >
              取消
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} aria-hidden="true" /> : null}
              {submitting ? '正在创建…' : submitLabel}
            </Button>
          </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
