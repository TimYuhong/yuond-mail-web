import React, { useLayoutEffect, useEffect, useState } from 'react';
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
import { Switch } from '@/components/ui/switch';
import JellyRadio from '@/components/JellyRadio';
import { api } from '../lib/api';
import { isCustomAccount } from '../lib/format';
import type { Account, AccountUpsertPayload } from '../lib/types';

interface AccountModalProps {
  open: boolean;
  editing?: Account | null;
  defaultMailHost?: string;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}

export function AccountModal({
  open,
  editing,
  defaultMailHost = '',
  onOpenChange,
  onSuccess,
}: AccountModalProps) {
  const isEdit = Boolean(editing);
  const [mailboxType, setMailboxType] = useState<'icloud' | 'custom'>('icloud');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [emailSuffix, setEmailSuffix] = useState('');
  // Only null accepts a late default. An explicitly cleared host stays empty.
  const [imapHost, setImapHost] = useState<string | null>('imap.mail.me.com');
  const [imapPort, setImapPort] = useState('993');
  const [imapUsername, setImapUsername] = useState('');
  const [imapPassword, setImapPassword] = useState('');
  const [enabled, setEnabled] = useState(true);
  const { submitting, begin, handleOpenChange } = useModalSubmit(open, editing?.id, onOpenChange);
  const [invalidField, setInvalidField] = useState('');
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (!open) return;
    setInvalidField('');
    setError('');
    if (editing) {
      const custom = isCustomAccount(editing);
      setMailboxType(custom ? 'custom' : 'icloud');
      setName(editing.name || '');
      setEmail(custom ? '' : editing.email || '');
      setEmailSuffix(
        custom ? (editing.email_suffix || editing.email?.replace(/^custom@/, '') || '') : ''
      );
      setImapHost(editing.imap_host || (custom ? null : 'imap.mail.me.com'));
      setImapPort(String(editing.imap_port || 993));
      setImapUsername(editing.imap_username || '');
      setImapPassword('');
      setEnabled(Boolean(editing.enabled));
    } else {
      setMailboxType('icloud');
      setName('');
      setEmail('');
      setEmailSuffix('');
      setImapHost('imap.mail.me.com');
      setImapPort('993');
      setImapUsername('');
      setImapPassword('');
      setEnabled(true);
    }
    // Refreshing the same account must not reset a draft or pending request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id]);

  useEffect(() => {
    if (open && !submitting && imapHost === null && defaultMailHost) {
      setImapHost((host) => host ?? defaultMailHost);
    }
  }, [open, submitting, imapHost, defaultMailHost]);

  const handleTypeChange = (val: string | number) => {
    const next = val === 'custom' ? 'custom' : 'icloud';
    setMailboxType(next);
    setError('');
    setInvalidField('');
    if (!isEdit) {
      setImapHost(next === 'icloud' ? 'imap.mail.me.com' : null);
      setImapPort('993');
    }
  };

  const fieldProps = (field: string) => ({
    name: 'imap-' + field,
    'aria-invalid': invalidField === field,
    'aria-describedby': invalidField === field ? 'acct-error' : undefined,
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const fail = (field: string, message: string) => {
      setInvalidField(field);
      setError(message);
      e.currentTarget.querySelector<HTMLInputElement>('#acct-' + field)?.focus();
    };
    if (mailboxType === 'icloud' && !email.trim()) return fail('email', '请填写 iCloud 邮箱地址');
    if (mailboxType === 'custom' && !emailSuffix.trim().replace(/^@/, '')) return fail('suffix', '请填写自定义域名后缀');
    if (!imapHost?.trim()) return fail('host', '请填写 IMAP 主机');
    const portNum = Number(imapPort.trim());
    if (!/^\d+$/.test(imapPort.trim()) || portNum < 1 || portNum > 65535) {
      fail('port', '端口请输入 1 到 65535 之间的整数');
      return;
    }
    if (!imapUsername.trim()) {
      fail('user', '请填写 IMAP 用户名');
      return;
    }
    if (!isEdit && !imapPassword.trim()) {
      fail('pass', '新增主号必须填写 IMAP 密码 / 专用密码');
      return;
    }

    const payload: AccountUpsertPayload = {
      name: name.trim(),
      mailbox_type: mailboxType,
      imap_host: imapHost.trim(),
      imap_port: portNum,
      imap_username: imapUsername.trim(),
      ...(imapPassword ? { imap_password: mailboxType === 'custom' ? imapPassword : imapPassword.trim() } : { imap_password: '' }),
      ...(mailboxType === 'custom'
        ? { email_suffix: emailSuffix.trim().replace(/^@/, '') }
        : { email: email.trim() }),
      ...(isEdit ? { enabled } : {}),
    };

    const attempt = begin();
    if (!attempt) return;
    setInvalidField('');
    setError('');
    try {
      if (isEdit && editing) {
        await api.updateAccount(editing.id, payload);
        if (!attempt.current()) return;
        toast.success('主号已更新');
      } else {
        await api.createAccount(payload);
        if (!attempt.current()) return;
        toast.success('主号已创建');
      }
      onSuccess();
      onOpenChange(false);
    } catch (err) {
      if (!attempt.current()) return;
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      attempt.finish();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={!submitting} aria-busy={submitting} className="max-h-[88dvh] overflow-y-auto sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>{isEdit ? '编辑主号' : '添加主号'}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? 'IMAP 密码留空则保持原有加密凭据不变。'
              : '支持添加 iCloud 主号（填 Apple 专用密码）或手动配置自定义域名 IMAP。'}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit}>
          <fieldset disabled={submitting} className="min-w-0 space-y-3.5">
          {!isEdit ? (
            <div className="space-y-1.5">
              <span className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                主号类型
              </span>
              <div>
                <JellyRadio
                  compact
                  ariaLabel="主号类型"
                  value={mailboxType}
                  onChange={handleTypeChange}
                  items={[
                    {
                      value: 'icloud',
                      label: 'iCloud 主号',
                      ariaControls: 'account-panel-icloud',
                    },
                    {
                      value: 'custom',
                      label: '自定义域名',
                      ariaControls: 'account-panel-custom',
                    },
                  ]}
                />
              </div>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="acct-name" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                名称备注（可选）
              </label>
              <Input
                id="acct-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：主力号"
              />
            </div>

            <div
              id="account-panel-icloud"
              hidden={mailboxType !== 'icloud'}
              className="space-y-1.5"
            >
              <label htmlFor="acct-email" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                iCloud 邮箱
              </label>
              <Input
                id="acct-email"
                {...fieldProps('email')}
                type="email" autoComplete="email" disabled={mailboxType !== 'icloud'}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@icloud.com"
              />
            </div>

            <div
              id="account-panel-custom"
              hidden={mailboxType !== 'custom'}
              className="space-y-1.5"
            >
              <label htmlFor="acct-suffix" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                域名后缀
              </label>
              <Input
                id="acct-suffix"
                {...fieldProps('suffix')}
                disabled={mailboxType !== 'custom'}
                value={emailSuffix}
                onChange={(e) => setEmailSuffix(e.target.value)}
                placeholder="example.com"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-[1fr_110px]">
            <div className="space-y-1.5">
              <label htmlFor="acct-host" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                IMAP 主机
              </label>
              <Input
                id="acct-host"
                {...fieldProps('host')}
                value={imapHost ?? ''}
                onChange={(e) => setImapHost(e.target.value)}
                placeholder="imap.mail.me.com"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="acct-port" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                端口
              </label>
              <Input
                id="acct-port"
                {...fieldProps('port')}
                inputMode="numeric"
                value={imapPort}
                onChange={(e) => setImapPort(e.target.value)}
                placeholder="993"
                className="tabular-nums"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="acct-user" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                IMAP 用户名
              </label>
              <Input
                id="acct-user"
                {...fieldProps('user')}
                autoComplete="username"
                value={imapUsername}
                onChange={(e) => setImapUsername(e.target.value)}
                placeholder={mailboxType === 'custom' ? 'inbox@example.com' : 'name@icloud.com'}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="acct-pass" className="text-xs font-medium" style={{ color: 'var(--ds-text-subtle)' }}>
                {isEdit ? '新密码（留空不改）' : 'IMAP 密码 / 专用密码'}
              </label>
              <Input
                id="acct-pass"
                {...fieldProps('pass')}
                autoComplete="current-password"
                type="password"
                value={imapPassword}
                onChange={(e) => setImapPassword(e.target.value)}
                placeholder={isEdit ? '留空保持原密码' : '必填'}
              />
            </div>
          </div>

          {isEdit ? (
            <div className="flex items-center justify-between rounded-[var(--ds-radius-control)] border px-3 py-2.5">
              <div>
                <p className="text-sm font-medium">启用该主号</p>
                <p className="text-xs" style={{ color: 'var(--ds-text-muted)' }}>
                  停用后暂停该主号的同步与监听
                </p>
              </div>
              <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="启用主号" />
            </div>
          ) : null}

          {error ? (
            <p id="acct-error" role="alert" className="text-xs font-medium" style={{ color: 'var(--ds-status-danger-text)' }}>
              {error}
            </p>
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
              {submitting ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} /> : null}
              {submitting ? '正在保存…' : isEdit ? '保存修改' : '创建主号'}
            </Button>
          </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
