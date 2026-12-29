import { memo, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Check, RefreshCw } from 'lucide';
import {
  ChevronDown,
  CircleAlert,
  Clock,
  Inbox,
  Mail,
  Pencil,
  Trash2,
} from 'lucide-react';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import type { StatusDotTone } from './MailBadges';
import { TooltipContent } from '@/components/ui/tooltip';
import { MailRowMenu, MailRowTooltip } from './MailRowOverlays';
import type { AccountRowModel } from '../lib/accountHealth';
import type { Account } from '../lib/types';
import MorphIcon from '@/components/MorphIcon';
import { AccountCard, useAccountCards } from './AccountCard';

interface AccountListProps {
  rows: AccountRowModel[];
  syncingIds: ReadonlySet<number>;
  onSync: (a: Account) => Promise<boolean>;
  onEdit: (a: Account) => void;
  onDelete: (a: Account) => void;
  onRelay: (a: Account) => void;
}

const STATUS_TONE: Record<AccountRowModel['status'], StatusDotTone> = {
  ok: 'ok', warning: 'warn', error: 'err', disabled: 'muted', pending: 'warn', unknown: 'muted',
};

const CHANNEL_LABEL: Record<string, string> = {
  IDLE: 'IDLE 在线',
  Apple: 'Apple 确认',
};

function formatSyncedTime(value?: string | null): { label: string; full: string } {
  if (!value) return { label: '—', full: '' };
  const raw = String(value).trim();
  if (!raw) return { label: '—', full: '' };
  const dt = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T'));
  if (Number.isNaN(dt.getTime())) {
    return { label: raw.length > 16 ? raw.slice(5, 16) : raw, full: raw };
  }
  const now = new Date();
  const hh = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  const isToday =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  return {
    label: isToday ? `${hh}:${mi}` : `${mm}-${dd} ${hh}:${mi}`,
    full: `${dt.getFullYear()}-${mm}-${dd} ${hh}:${mi}`,
  };
}

function getSecondaryIdentity(row: AccountRowModel): string {
  const { account, name, custom } = row;
  const email = account.email?.trim() || '';
  const main = name.trim().toLowerCase();

  if (custom) {
    const domain = (account.email_suffix || account.email?.replace(/^custom@/, '') || name)
      .trim()
      .replace(/^@/, '')
      .toLowerCase();
    const remark = account.name?.trim() || '';
    const hasRemark =
      Boolean(remark) &&
      remark.toLowerCase() !== domain &&
      remark.toLowerCase() !== main &&
      remark.toLowerCase() !== email.toLowerCase();
    return hasRemark ? remark : '';
  }
  return email.toLowerCase() !== main ? email : '';
}

function getChannelLabel(channel: string): string {
  const raw = channel.trim();
  if (!raw) return '—';
  return CHANNEL_LABEL[raw] || raw;
}

const AccountListCard = memo(function AccountListCard({
  row,
  syncing,
  cards,
  onSync,
  onEdit,
  onDelete,
  onRelay,
}: {
  row: AccountRowModel;
  syncing: boolean;
  cards: ReturnType<typeof useAccountCards>;
  onSync: (a: Account) => Promise<boolean>;
  onEdit: (a: Account) => void;
  onDelete: (a: Account) => void;
  onRelay: (a: Account) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [pendingSync, setPendingSync] = useState(false);
  const [submittedSync, setSubmittedSync] = useState(false);
  const syncBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const actionTimerRef = useRef<number | null>(null);
  const checkTimerRef = useRef<number | null>(null);
  const pendingActionRef = useRef<(() => void) | null>(null);
  const { account, name, custom, issue, count, status, label, channel } = row;
  const synced = formatSyncedTime(account.last_synced_at);
  const secondary = getSecondaryIdentity(row);
  const issueId = `account-issue-${account.id}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (actionTimerRef.current !== null) window.clearTimeout(actionTimerRef.current);
      if (checkTimerRef.current !== null) window.clearTimeout(checkTimerRef.current);
    };
  }, []);

  const busy = pendingSync || syncing;
  const showSubmitted = submittedSync && !busy;

  const handleSync = async () => {
    if (syncBusyRef.current || busy) return;
    syncBusyRef.current = true;
    if (checkTimerRef.current !== null) {
      window.clearTimeout(checkTimerRef.current);
      checkTimerRef.current = null;
    }
    setSubmittedSync(false);
    setPendingSync(true);
    try {
      const submitted = await onSync(account);
      if (!mountedRef.current || !submitted) return;
      setSubmittedSync(true);
      checkTimerRef.current = window.setTimeout(() => {
        checkTimerRef.current = null;
        if (mountedRef.current) setSubmittedSync(false);
      }, 1600);
    } catch {
      // 失败不打勾，错误提示由上层负责。
    } finally {
      syncBusyRef.current = false;
      if (mountedRef.current) setPendingSync(false);
    }
  };

  const queueMenuAction = (action: () => void) => {
    pendingActionRef.current = action;
  };

  const handleMenuOpenChange = (open: boolean) => {
    if (open) return;
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    if (!action) return;
    if (actionTimerRef.current !== null) window.clearTimeout(actionTimerRef.current);
    // 先等菜单关闭并恢复焦点，再交给对话框接管焦点。
    actionTimerRef.current = window.setTimeout(() => {
      actionTimerRef.current = null;
      action();
    }, 0);
  };

  const syncLabel = busy
    ? `正在同步 ${name}`
    : showSubmitted
      ? `同步请求已提交 ${name}`
      : `同步 ${name}`;
  const syncHint = busy ? '同步中…' : showSubmitted ? '同步请求已提交' : '立即同步';

  return (
    <AccountCard
      {...cards}
      id={account.id}
      name={name}
      secondary={secondary}
      custom={custom}
      status={status}
      server={account.imap_host?.trim()}
      tone={STATUS_TONE[status]}
      label={label}
      relay={custom ? undefined : {
        label: 'Maddy 转发', description: `Maddy 转发 ${name}`, onClick: () => onRelay(account),
      }}
      actions={
        <>
          <MailRowTooltip>
            <Button variant="ghost" size="icon-sm"
              type="button"
              className={`account-list-btn${showSubmitted ? ' is-submitted' : ''}`}
              onClick={() => void handleSync()}
              aria-disabled={busy || undefined}
              aria-busy={busy || undefined}
              aria-label={syncLabel}
              title={syncHint}
            >
              <MorphIcon
                icon={showSubmitted ? Check : RefreshCw}
                className={busy ? 'account-list-spin' : undefined}
                size={15}
                strokeWidth={showSubmitted ? 2 : 1.7}
              />
            </Button>
            <TooltipContent sideOffset={6}>{syncHint}</TooltipContent>
          </MailRowTooltip>
          <MailRowMenu
            variant="account" id={account.id} label={`更多操作 ${name}`}
            tooltip="更多操作" onOpenChange={handleMenuOpenChange}
          >
            {() => (
              <>
                <DropdownMenuItem
                  className="gap-2"
                  aria-label={`编辑 ${name}`}
                  onSelect={() => queueMenuAction(() => onEdit(account))}
                >
                  <Pencil size={14} strokeWidth={1.7} aria-hidden="true" />
                  编辑主号
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  className="gap-2"
                  aria-label={`删除 ${name}`}
                  onSelect={() => queueMenuAction(() => onDelete(account))}
                >
                  <Trash2 size={14} strokeWidth={1.7} aria-hidden="true" />
                  删除主号
                </DropdownMenuItem>
              </>
            )}
          </MailRowMenu>
        </>
      }
    >
      <div className="op-card-recessed account-list-body account-list-metrics">
        <div className="account-list-metric">
          <span className="account-list-metric-label">
            <Mail size={14} strokeWidth={1.7} aria-hidden="true" />
            邮箱数
          </span>
          <div className="account-list-metric-value account-list-mono">
            {count === null ? '—' : count}
            {count !== null ? <span className="account-list-unit">个</span> : null}
          </div>
        </div>

        <div className="account-list-metric">
          <span className="account-list-metric-label">
            <Clock size={14} strokeWidth={1.7} aria-hidden="true" />
            最近同步
          </span>
          <div
            className="account-list-metric-value account-list-mono"
            title={synced.full || undefined}
          >
            {synced.label}
          </div>
        </div>

        <div className="account-list-metric">
          <span className="account-list-metric-label">
            <Inbox size={14} strokeWidth={1.7} aria-hidden="true" />
            收件方式
          </span>
          <div className="account-list-metric-value" title={channel || undefined}>
            {getChannelLabel(channel)}
          </div>
        </div>
      </div>

      {issue ? (
        <div className="account-list-issue">
          <Button variant="ghost" size="sm"
            type="button"
            className="account-list-issue-toggle"
            aria-expanded={expanded}
            aria-controls={issueId}
            aria-label={`${expanded ? '收起' : '查看'} ${name} 的问题说明`}
            onClick={() => setExpanded((value) => !value)}
          >
            <CircleAlert size={13} strokeWidth={1.7} aria-hidden="true" />
            <span>{expanded ? '收起问题说明' : '查看问题说明'}</span>
            <ChevronDown
              className="account-list-issue-chevron"
              size={13}
              strokeWidth={1.8}
              aria-hidden="true"
            />
          </Button>
          <motion.div
            className="account-list-issue-shell"
            initial={false}
            animate={{ height: expanded ? 'auto' : 0, opacity: expanded ? 1 : 0 }}
            transition={cards.reduce ? { duration: 0 } : { duration: 0.18, ease: 'easeOut' }}
            aria-hidden={!expanded}
          >
            <div
              id={issueId}
              role="region"
              aria-label={`${name} 的问题说明`}
              tabIndex={expanded ? 0 : -1}
              className="account-list-issue-panel"
            >
              <p className="account-list-issue-text">{issue}</p>
            </div>
          </motion.div>
        </div>
      ) : null}
    </AccountCard>
  );
});

export function AccountList({
  rows,
  syncingIds,
  onSync,
  onEdit,
  onDelete,
  onRelay,
}: AccountListProps) {
  const cards = useAccountCards();

  if (rows.length === 0) return null;

  return (
    <section className="account-list" aria-label="主号列表">
      <div className="account-list-grid">
        {rows.map((row) => (
          <AccountListCard
            key={row.account.id}
            row={row}
            syncing={syncingIds.has(row.account.id)}
            cards={cards}
            onSync={onSync}
            onEdit={onEdit}
            onDelete={onDelete}
            onRelay={onRelay}
          />
        ))}
      </div>
    </section>
  );
}
