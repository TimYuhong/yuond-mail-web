import React, { useEffect, useLayoutEffect, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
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
import './account-modals.css';

interface AccountModalProps {
  open: boolean;
  editing?: Account | null;
  defaultMailHost?: string;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}

type MailboxType = 'icloud' | 'custom';

interface AccountDraft {
  email: string;
  emailSuffix: string;
  // null accepts a late default; an explicitly cleared host stays empty.
  imapHost: string | null;
  imapPort: string;
  imapUsername: string;
  imapPassword: string;
  usernameTouched: boolean;
}

function createDraft(type: MailboxType): AccountDraft {
  return {
    email: '',
    emailSuffix: '',
    imapHost: type === 'icloud' ? 'imap.mail.me.com' : null,
    imapPort: '993',
    imapUsername: '',
    imapPassword: '',
    usernameTouched: false,
  };
}

export function AccountModal({
  open,
  editing,
  defaultMailHost = '',
  onOpenChange,
  onSuccess,
}: AccountModalProps) {
  const isEdit = Boolean(editing);
  const [mailboxType, setMailboxType] = useState<MailboxType>('icloud');
  const [drafts, setDrafts] = useState<Record<MailboxType, AccountDraft>>(() => ({
    icloud: createDraft('icloud'),
    custom: createDraft('custom'),
  }));
  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const { submitting, begin, handleOpenChange } = useModalSubmit(open, editing?.id, onOpenChange);
  const [invalidField, setInvalidField] = useState('');
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (!open) {
      // The lazy component stays mounted. Drop both passwords on dismissal.
      setDrafts(prev => prev.icloud.imapPassword || prev.custom.imapPassword ? {
        icloud: { ...prev.icloud, imapPassword: '' },
        custom: { ...prev.custom, imapPassword: '' },
      } : prev);
      return;
    }
    setInvalidField('');
    setError('');
    setAdvancedOpen(false);
    if (editing) {
      const custom = isCustomAccount(editing);
      const type: MailboxType = custom ? 'custom' : 'icloud';
      setMailboxType(type);
      setName(editing.name || '');
      setEnabled(Boolean(editing.enabled));
      const next: Record<MailboxType, AccountDraft> = {
        icloud: createDraft('icloud'),
        custom: createDraft('custom'),
      };
      next[type] = {
        email: custom ? '' : editing.email || '',
        emailSuffix: custom
          ? editing.email_suffix || editing.email?.replace(/^custom@/, '') || ''
          : '',
        imapHost: editing.imap_host || (custom ? null : 'imap.mail.me.com'),
        imapPort: String(editing.imap_port || 993),
        imapUsername: editing.imap_username || '',
        imapPassword: '',
        usernameTouched: true,
      };
      setDrafts(next);
    } else {
      setMailboxType('icloud');
      setName('');
      setEnabled(true);
      setDrafts({
        icloud: createDraft('icloud'),
        custom: createDraft('custom'),
      });
    }
    // Refreshing the same account must not reset a draft or pending request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id]);

  useEffect(() => {
    if (!open || submitting || !defaultMailHost) return;
    setDrafts((prev) => {
      const current = prev[mailboxType];
      if (current.imapHost !== null) return prev;
      return {
        ...prev,
        [mailboxType]: { ...current, imapHost: defaultMailHost },
      };
    });
  }, [open, submitting, mailboxType, defaultMailHost]);

  const draft = drafts[mailboxType];

  const updateDraft = (
    type: MailboxType,
    patch: Partial<AccountDraft> | ((current: AccountDraft) => AccountDraft)
  ) => {
    setDrafts((prev) => ({
      ...prev,
      [type]: typeof patch === 'function' ? patch(prev[type]) : { ...prev[type], ...patch },
    }));
  };

  const handleTypeChange = (val: string | number) => {
    const next: MailboxType = val === 'custom' ? 'custom' : 'icloud';
    setMailboxType(next);
    setError('');
    setInvalidField('');
  };

  const handleEmailChange = (value: string) => {
    updateDraft(mailboxType, (current) => ({
      ...current,
      email: value,
      ...(mailboxType === 'icloud' && !current.usernameTouched
        ? { imapUsername: value.trim() }
        : {}),
    }));
  };

  const fieldProps = (field: string) => ({
    name: 'imap-' + field,
    onInput: () => {
      if (invalidField !== field) return;
      setInvalidField('');
      setError('');
    },
    'aria-invalid': invalidField === field,
    'aria-describedby': invalidField === field ? 'acct-error' : undefined,
  });

  const focusField = (field: string) => {
    window.setTimeout(() => {
      const el = document.getElementById('acct-' + field) as HTMLInputElement | null;
      if (!el || el.disabled) return;
      el.focus({ preventScroll: true });
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    }, 0);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const fail = (field: string, message: string) => {
      setInvalidField(field);
      setError(message);
      if (field === 'host' || field === 'port') {
        setAdvancedOpen(true);
      }
      focusField(field);
    };
    const current = drafts[mailboxType];
    if (mailboxType === 'icloud' && !current.email.trim()) {
      fail('email', '请填写 iCloud 邮箱地址');
      return;
    }
    if (mailboxType === 'icloud' && e.currentTarget.querySelector<HTMLInputElement>('#acct-email')?.validity.typeMismatch) {
      fail('email', '请填写完整的 iCloud 邮箱地址');
      return;
    }
    if (mailboxType === 'custom' && !current.emailSuffix.trim().replace(/^@/, '')) {
      fail('suffix', '请填写自定义域名后缀');
      return;
    }
    const host = current.imapHost?.trim() || '';
    if (!host) {
      fail('host', '请填写 IMAP 主机');
      return;
    }
    const portText = current.imapPort.trim();
    const portNum = Number(portText);
    if (!/^\d+$/.test(portText) || portNum < 1 || portNum > 65535) {
      fail('port', '端口请输入 1 到 65535 之间的整数');
      return;
    }
    if (!current.imapUsername.trim()) {
      fail('user', '请填写 IMAP 用户名');
      return;
    }
    if (!isEdit && !current.imapPassword.trim()) {
      fail('pass', mailboxType === 'icloud' ? '请填写 Apple 专用密码' : '请填写 IMAP 密码');
      return;
    }

    const payload: AccountUpsertPayload = {
      name: name.trim(),
      mailbox_type: mailboxType,
      imap_host: host,
      imap_port: portNum,
      imap_username: current.imapUsername.trim(),
      ...(current.imapPassword
        ? {
            imap_password:
              mailboxType === 'custom' ? current.imapPassword : current.imapPassword.trim(),
          }
        : { imap_password: '' }),
      ...(mailboxType === 'custom'
        ? { email_suffix: current.emailSuffix.trim().replace(/^@/, '') }
        : { email: current.email.trim() }),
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
      <DialogContent
        showCloseButton={!submitting}
        aria-busy={submitting}
        className="sm:max-w-[500px]"
      >
        <DialogHeader>
          <DialogTitle>{isEdit ? '编辑主号' : '添加主号'}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? 'IMAP 密码留空则保持原有加密凭据不变。'
              : mailboxType === 'icloud'
                ? '使用 iCloud 邮箱和 Apple 专用密码连接。'
                : '填写域名和 IMAP 登录信息。主机与端口可在高级设置中调整。'}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} noValidate>
          <fieldset disabled={submitting} className="min-w-0 space-y-3">
            {!isEdit ? (
              <div className="space-y-1.5">
                <span
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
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
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor="acct-name"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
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
                className="min-w-0 space-y-1.5"
              >
                <label
                  htmlFor="acct-email"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  iCloud 邮箱
                </label>
                <Input
                  id="acct-email"
                  {...fieldProps('email')}
                  type="email"
                  autoComplete="email"
                  aria-required={mailboxType === 'icloud'}
                  disabled={mailboxType !== 'icloud'}
                  value={drafts.icloud.email}
                  onChange={(e) => handleEmailChange(e.target.value)}
                  placeholder="name@icloud.com"
                />
              </div>

              <div
                id="account-panel-custom"
                hidden={mailboxType !== 'custom'}
                className="min-w-0 space-y-1.5"
              >
                <label
                  htmlFor="acct-suffix"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  域名后缀
                </label>
                <Input
                  id="acct-suffix"
                  {...fieldProps('suffix')}
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-required={mailboxType === 'custom'}
                  disabled={mailboxType !== 'custom'}
                  value={drafts.custom.emailSuffix}
                  onChange={(e) => updateDraft('custom', { emailSuffix: e.target.value })}
                  placeholder="example.com"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor="acct-user"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  IMAP 用户名
                </label>
                <Input
                  id="acct-user"
                  {...fieldProps('user')}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-required="true"
                  value={draft.imapUsername}
                  onChange={(e) =>
                    updateDraft(mailboxType, {
                      imapUsername: e.target.value,
                      usernameTouched: true,
                    })
                  }
                  placeholder={mailboxType === 'custom' ? 'inbox@example.com' : 'name@icloud.com'}
                />
              </div>
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor="acct-pass"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  {isEdit
                    ? '新密码（留空不改）'
                    : mailboxType === 'icloud'
                      ? 'Apple 专用密码'
                      : 'IMAP 密码'}
                </label>
                <Input
                  id="acct-pass"
                  {...fieldProps('pass')}
                  autoComplete="current-password"
                  type="password"
                  aria-required={!isEdit}
                  value={draft.imapPassword}
                  onChange={(e) =>
                    updateDraft(mailboxType, { imapPassword: e.target.value })
                  }
                  placeholder={
                    isEdit
                      ? '留空保持原密码'
                      : mailboxType === 'icloud'
                        ? '填写 Apple 专用密码'
                        : '必填'
                  }
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="acct-advanced-toggle w-full justify-between"
                aria-expanded={advancedOpen}
                aria-controls="acct-advanced-panel"
                onClick={() => setAdvancedOpen((openPanel) => !openPanel)}
              >
                <span>高级设置（IMAP 主机与端口）</span>
                <ChevronDown className="console-disclosure size-4" strokeWidth={1.7} aria-hidden="true" />
              </Button>
              <div id="acct-advanced-panel" hidden={!advancedOpen} className="acct-advanced-panel">
                <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
                  <div className="min-w-0 space-y-1.5">
                    <label
                      htmlFor="acct-host"
                      className="text-xs font-medium"
                      style={{ color: 'var(--ds-text-subtle)' }}
                    >
                      IMAP 主机
                    </label>
                    <Input
                      id="acct-host"
                      {...fieldProps('host')}
                      inputMode="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-required="true"
                      value={draft.imapHost ?? ''}
                      onChange={(e) =>
                        updateDraft(mailboxType, { imapHost: e.target.value })
                      }
                      placeholder="imap.mail.me.com"
                    />
                  </div>
                  <div className="min-w-0 space-y-1.5">
                    <label
                      htmlFor="acct-port"
                      className="text-xs font-medium"
                      style={{ color: 'var(--ds-text-subtle)' }}
                    >
                      端口
                    </label>
                    <Input
                      id="acct-port"
                      {...fieldProps('port')}
                      aria-required="true"
                      inputMode="numeric"
                      value={draft.imapPort}
                      onChange={(e) =>
                        updateDraft(mailboxType, { imapPort: e.target.value })
                      }
                      placeholder="993"
                      className="tabular-nums"
                    />
                  </div>
                </div>
                <p className="acct-advanced-note">
                  {mailboxType === 'icloud' ? 'iCloud 默认使用 imap.mail.me.com:993。' : '请确认服务器已启用 IMAP。'}
                </p>
              </div>
            </div>

            {isEdit ? (
              <div className="flex items-center justify-between gap-3 rounded-[var(--ds-radius-control)] border px-3 py-2.5">
                <div className="min-w-0">
                  <label htmlFor="acct-enabled" className="block cursor-pointer text-sm font-medium">
                    启用该主号
                  </label>
                  <p
                    id="acct-enabled-desc"
                    className="text-xs"
                    style={{ color: 'var(--ds-text-muted)' }}
                  >
                    停用后暂停该主号的同步与监听
                  </p>
                </div>
                <Switch
                  id="acct-enabled"
                  checked={enabled}
                  onCheckedChange={setEnabled}
                  aria-describedby="acct-enabled-desc"
                />
              </div>
            ) : null}

            {error ? (
              <p
                id="acct-error"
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
                {submitting ? (
                  <Loader2 className="size-4 animate-spin" strokeWidth={1.7} aria-hidden="true" />
                ) : null}
                {submitting ? '正在保存…' : isEdit ? '保存修改' : '创建主号'}
              </Button>
            </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
