import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { motion } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useIntentPreloader } from '@/lib/routePreload';
import { Check, RefreshCw } from 'lucide';
import {
  ArrowUpRight,
  ChevronDown,
  CircleAlert,
  Clock,
  Inbox,
  Mail,
  MoreHorizontal,
  Pencil,
  Server,
  Trash2,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { AccountRowModel } from '../lib/accountHealth';
import type { Account } from '../lib/types';
import { AccountMark } from './AccountMark';
import { useAccountTransition } from './accountTransition';
import MorphIcon from '@/components/MorphIcon';
import './account-list.css';
import { useAccountLight } from './useAccountLight';

interface AccountListProps {
  rows: AccountRowModel[];
  syncingIds: ReadonlySet<number>;
  onSync: (a: Account) => Promise<boolean>;
  onEdit: (a: Account) => void;
  onDelete: (a: Account) => void;
  onRelay: (a: Account) => void;
}

const STATUS_DOT_CLASS: Record<AccountRowModel['status'], string> = {
  ok: 'is-ok',
  warning: 'is-warn',
  error: 'is-err',
  disabled: '',
  pending: 'is-warn',
  unknown: '',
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
  const parts: string[] = [];
  const host = account.imap_host?.trim() || '';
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
    if (hasRemark) parts.push(remark);
    if (host) parts.push(host);
  } else {
    if (email && email.toLowerCase() !== main) parts.push(email);
    if (host) parts.push(host);
  }

  return parts.length > 0 ? parts.join(' · ') : `#${account.id}`;
}

function getChannelLabel(channel: string): string {
  const raw = channel.trim();
  if (!raw) return '—';
  return CHANNEL_LABEL[raw] || raw;
}

interface DetailPreloadHandlers {
  onPointerEnter: (event: ReactPointerEvent<HTMLAnchorElement>) => void;
  onPointerLeave: () => void;
  onPointerCancel: () => void;
  onPointerDown: (event: ReactPointerEvent<HTMLAnchorElement>) => void;
  onFocus: () => void;
}

function AccountListCard({
  row,
  syncing,
  enableEnter,
  reduce,
  detailPreload,
  onSync,
  onEdit,
  onDelete,
  onRelay,
}: {
  row: AccountRowModel;
  syncing: boolean;
  enableEnter: boolean;
  reduce: boolean;
  detailPreload: DetailPreloadHandlers;
  onSync: (a: Account) => Promise<boolean>;
  onEdit: (a: Account) => void;
  onDelete: (a: Account) => void;
  onRelay: (a: Account) => void;
}) {
  const { search } = useLocation();
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingSync, setPendingSync] = useState(false);
  const [submittedSync, setSubmittedSync] = useState(false);
  const syncBusyRef = useRef(false);
  const { handlers, light } = useAccountLight();
  const mountedRef = useRef(true);
  const actionTimerRef = useRef<number | null>(null);
  const checkTimerRef = useRef<number | null>(null);
  const pendingActionRef = useRef<(() => void) | null>(null);
  const { account, name, custom, issue, count, status, label, channel } = row;
  const synced = formatSyncedTime(account.last_synced_at);
  const secondary = getSecondaryIdentity(row);
  const issueId = `account-issue-${account.id}`;
  const nameId = `account-card-name-${account.id}`;
  const transition = useAccountTransition(account.id, 'list');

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
    setMenuOpen(open);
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
    <motion.article
      className="account-list-card account-surface"
      data-status={status}
      aria-labelledby={nameId}
      {...handlers}
      layout={reduce ? false : 'position'}
      initial={reduce || !enableEnter ? false : { opacity: 0, y: 3 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        reduce
          ? { duration: 0 }
          : {
              duration: 0.2,
              ease: [0.22, 1, 0.36, 1],
              opacity: { duration: 0.15, ease: 'easeOut' },
            }
      }
    >
      {!reduce && light}
      <header className="account-list-card-head">
        <div ref={transition.ref} className="account-list-card-id">
          <span className="account-list-icon" aria-hidden="true">
            <AccountMark name={name} custom={custom} />
          </span>
          <div className="account-list-card-title">
            <div className="account-list-name-row">
              <Link
                id={nameId}
                data-account-name=""
                onClick={transition.capture}
                {...detailPreload}
                to={`/accounts/${account.id}`}
                state={{ accountsSearch: search }}
                className="account-list-name"
                title={name}
              >
                {name}
              </Link>
              <span className="account-list-type-tag">
                {custom ? '自建域名' : 'iCloud'}
              </span>
            </div>
            <p className="account-list-sub" title={secondary}>
              {secondary}
            </p>
          </div>
        </div>

        <span className="account-list-status" title={label}>
          <span
            className={`op-status-dot ${STATUS_DOT_CLASS[status]}`.trim()}
            aria-hidden="true"
          />
          <span className="account-list-status-label">{label}</span>
        </span>
      </header>

      <div className="account-list-metrics">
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
          <button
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
          </button>
          <motion.div
            className="account-list-issue-shell"
            initial={false}
            animate={{ height: expanded ? 'auto' : 0, opacity: expanded ? 1 : 0 }}
            transition={reduce ? { duration: 0 } : { duration: 0.18, ease: 'easeOut' }}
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

      <footer className="account-list-card-foot">
        <div className="account-list-foot-left">
          <Link
            to={`/accounts/${account.id}`}
            state={{ accountsSearch: search }}
            className="account-list-detail-link"
            onClick={transition.capture}
            {...detailPreload}
            aria-label={`进入 ${name} 详情`}
          >
            进入详情
            <ArrowUpRight size={13} strokeWidth={1.8} aria-hidden="true" />
          </Link>
          {!custom ? (
            <button
              type="button"
              className="account-list-relay-btn"
              aria-label={`Maddy 转发 ${name}`}
              onClick={() => onRelay(account)}
            >
              <Server size={13} strokeWidth={1.7} aria-hidden="true" />
              Maddy 转发
            </button>
          ) : null}
        </div>

        <div className="account-list-foot-actions">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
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
              </button>
            </TooltipTrigger>
            <TooltipContent sideOffset={6}>{syncHint}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="account-list-btn"
                    aria-label={`更多操作 ${name}`}
                  >
                    <MoreHorizontal size={16} strokeWidth={1.7} aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent sideOffset={6}>更多操作</TooltipContent>
              <DropdownMenuContent align="end" className="w-44">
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
              </DropdownMenuContent>
            </DropdownMenu>
          </Tooltip>
        </div>
      </footer>
    </motion.article>
  );
}

export function AccountList({
  rows,
  syncingIds,
  onSync,
  onEdit,
  onDelete,
  onRelay,
}: AccountListProps) {
  const reduce = usePrefersReducedMotion();
  const [ready, setReady] = useState(false);
  const intentPreload = useIntentPreloader();
  const detailPreload = useMemo<DetailPreloadHandlers>(
    () => ({
      onPointerEnter: (event) => intentPreload.onHoverStart('accountDetail', event),
      onPointerLeave: intentPreload.cancel,
      onPointerCancel: intentPreload.cancel,
      onPointerDown: (event) => intentPreload.onPress('accountDetail', event),
      onFocus: () => intentPreload.onFocus('accountDetail'),
    }),
    [intentPreload]
  );

  useEffect(() => {
    setReady(true);
  }, []);

  if (rows.length === 0) return null;

  return (
    <section className="account-list" aria-label="主号列表">
      <div className="account-list-grid">
        {rows.map((row) => (
          <AccountListCard
            key={row.account.id}
            row={row}
            syncing={syncingIds.has(row.account.id)}
            enableEnter={ready}
            reduce={reduce}
            detailPreload={detailPreload}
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
