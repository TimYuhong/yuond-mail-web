import { ReviewSummary } from './ReviewSummary';
import { BatchQuantity, useBatchGeneration } from './BatchGeneration';
import React, { useLayoutEffect, useMemo, useState } from 'react';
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
import { ConsoleFilter } from './ConsoleFilter';
import { SearchableSelect } from '@/design-system/patterns';
import { api } from '../lib/api';
import { formatAccountDisplay, isCustomAccount, accountSuffix } from '../lib/format';
import type { Account } from '../lib/types';

type AliasCreateModalProps = {
  open: boolean;
  accounts: Account[];
  initialMode?: 'single' | 'random';
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
} & (
  | { defaultAccountId?: number | null; fixedAccountId?: never }
  | { fixedAccountId: number; defaultAccountId?: never }
);

export function AliasCreateModal({
  open,
  accounts,
  initialMode = 'single',
  defaultAccountId,
  fixedAccountId,
  onOpenChange,
  onSuccess,
}: AliasCreateModalProps) {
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
    setMode(initialMode);
    setInvalidField('');
    setError('');
    const initialId = fixedAccountId ?? defaultAccountId;
    if (initialId != null) {
      setAccountId(String(initialId));
    } else if (accounts.length > 0) {
      setAccountId((prev) => accounts.some((item) => String(item.id) === prev) ? prev : String(accounts[0].id));
    } else {
      setAccountId('');
    }
    // Intentionally omit `accounts` so parent re-renders never wipe typed inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultAccountId, fixedAccountId, initialMode]);

  const selectedId = fixedAccountId === undefined ? accountId : String(fixedAccountId);
  const { raw: randomCount, setRaw: setRandomCount, amount, report } = useBatchGeneration(selectedId);
  useLayoutEffect(() => setReview(false), [mode, selectedId, randomCount]);
  const selectedAccount = useMemo(
    () => accounts.find((a) => String(a.id) === selectedId) || null,
    [accounts, selectedId]
  );
  const accountOptions = useMemo(
    () => fixedAccountId == null
      ? accounts.map(a => ({ value: String(a.id), label: formatAccountDisplay(a) }))
      : [],
    [accounts, fixedAccountId]
  );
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
        const count = amount;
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
        report(created);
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

        <form
          onSubmit={handleSubmit}
          onKeyDown={event => {
            // Enter belongs to the open account picker, including a search
            // with no highlighted choice. Don't submit the previous account.
            if (event.key === 'Enter' && !event.nativeEvent.isComposing &&
                event.target instanceof HTMLInputElement &&
                event.target.matches('[role="combobox"][aria-expanded="true"]')) {
              event.preventDefault();
            }
          }}
          noValidate
        >
          <fieldset disabled={submitting} className="min-w-0 space-y-3">
          {fixedAccountId === undefined ? (
            <SearchableSelect
              className="op-searchable-select"
              label="所属主号"
              options={accountOptions}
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

          {allowRandom && (
            <ConsoleFilter<'single' | 'random'>
              label="创建方式"
              options={[{ value: 'single', label: '手动创建' }, { value: 'random', label: '批量随机生成' }]}
              value={mode}
              onChange={(value) => { setMode(value); setInvalidField(''); setError(''); }}
              className="grid w-full grid-cols-2"
              buttonClassName="w-full"
            />
          )}
          {!allowRandom || mode === 'single' ? (
            <div className="space-y-3">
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
            </div>
          ) : (
            <div className="space-y-3">
              <BatchQuantity
                id="alias-count"
                value={randomCount}
                errorId={invalidField === 'count' ? 'alias-error' : undefined}
                onChange={(value) => {
                  setRandomCount(value);
                  setInvalidField('');
                  setError('');
                }}
              />
              {review && selectedAccount && amount ? (
                <ReviewSummary label={`主号 #${selectedAccount.id} · 核对生成任务`}
                  value={`${amount} 个邮箱 · @${accountSuffix(selectedAccount)}`}
                  hint="地址由服务器随机分配，生成后可在任务中心复制。" />
              ) : (
                <p className="text-xs text-[var(--op-text-3)]">
                  单次 1–1000 个{selectedAccount && ` · 后缀 @${accountSuffix(selectedAccount)}`}
                </p>
              )}
            </div>
          )}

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
