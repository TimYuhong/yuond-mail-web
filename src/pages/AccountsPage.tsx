import { useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Globe, Loader2, MoreHorizontal, Plus, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AccountList } from '../components/AccountList';
import { AccountToolbar } from '../components/AccountToolbar';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useAuthCore } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { useAccounts } from '../hooks/useAccounts';
import { useLazyModals } from '../hooks/useLazyModals';
import { useAccountsReturnPosition } from '../hooks/useReturnPosition';
import { buildAccountRows, type AccountFilter } from '../lib/accountHealth';
import { api } from '../lib/api';
import { usesLocalRelay, formatAccountDisplay } from '../lib/format';
import type { Account } from '../lib/types';
import './console-layout.css';
import './accounts-r51.css';

const ACCOUNT_FILTERS: readonly AccountFilter[] = ['all', 'custom', 'icloud', 'attention'];

const ACCOUNTS_MODAL_LOADERS = {
  onboard: () => import('../components/DomainOnboardModal').then((m) => m.DomainOnboardModal),
  account: () => import('../components/AccountModal').then((m) => m.AccountModal),
  relay: () => import('../components/MaddyRelayModal').then((m) => m.MaddyRelayModal),
};

function parseAccountSearch(params: URLSearchParams) {
  const rawFilter = params.get('filter') || '';
  const filter: AccountFilter = (ACCOUNT_FILTERS as readonly string[]).includes(rawFilter)
    ? (rawFilter as AccountFilter)
    : 'all';
  return { q: params.get('q') || '', filter };
}

function listErrorReason(message: string) {
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return '无法连接服务，请检查网络后重试。';
  }
  if (/timeout|timed out|超时/i.test(message)) return '请求超时，请稍后重试。';
  if (message === 'HTTP 403') return '当前账号无权查看主号，请检查账号权限。';
  if (message === '加载主号失败' || !message.trim()) return '请检查网络或服务状态后重试。';
  return message;
}

export function AccountsPage() {
  const { sessionGen } = useAuthCore();
  const { search } = useLocation();
  const {
    accounts, domains, mailHost, loading, refreshing, listError, domainsError,
    domainState, helperAvailable, refresh, sync, syncingIds,
  } = useAccounts();
  const [searchParams, setSearchParams] = useSearchParams();
  const { q: query, filter } = parseAccountSearch(searchParams);
  function updateFilters(q: string, nextFilter: AccountFilter) {
    const next = new URLSearchParams(searchParams);
    if (q) next.set('q', q);
    else next.delete('q');
    if (nextFilter === 'all') next.delete('filter');
    else next.set('filter', nextFilter);
    setSearchParams(next, { replace: true });
  }
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [maddyTarget, setMaddyTarget] = useState<Account | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null);
  const [deleting, setDeleting] = useState(false);
  const scope = useRef<HTMLDivElement>(null);
  const helperUnavailable = helperAvailable === false;
  const pendingOnboard = useRef(false);
  const modals = useLazyModals(ACCOUNTS_MODAL_LOADERS, { blocked: Boolean(deleteTarget) });

  const menuProps = {
    align: 'end' as const,
    onCloseAutoFocus() {
      if (!pendingOnboard.current) return;
      pendingOnboard.current = false;
      // 保留菜单默认的焦点归还，让弹窗在菜单退出后接管焦点。
      if (!helperUnavailable) void modals.open('onboard', 'mobile-menu');
    },
  };

  const rows = useMemo(
    () => buildAccountRows(accounts, domains, mailHost, domainState),
    [accounts, domains, mailHost, domainState]
  );
  const keyword = query.trim().toLowerCase();

  const visibleRows = useMemo(() => {
    if (filter === 'all' && !keyword) {
      return [...rows].sort((a, b) => Number(b.attention) - Number(a.attention));
    }
    return rows.filter(row => {
      if (filter === 'attention' && !row.attention) return false;
      if (filter === 'custom' && !row.custom) return false;
      if (filter === 'icloud' && row.custom) return false;
      const { name, email, email_suffix } = row.account;
      return !keyword || [row.name, name, email, email_suffix].some(
        value => value?.toLowerCase().includes(keyword)
      );
    });
  }, [rows, filter, keyword]);

  const openAccount = (account: Account | null, trigger = 'card-edit') => {
    void modals.open('account', trigger, {
      beforeOpen: () => setEditingAccount(account),
      toastOnSlow: trigger === 'card-edit',
    });
  };

  const openRelay = (account: Account) => {
    void modals.open('relay', 'card-relay', {
      beforeOpen: () => setMaddyTarget(account),
      toastOnSlow: true,
    });
  };

  const requestDelete = (account: Account) => {
    if (!modals.isBusy()) setDeleteTarget(account);
  };

  const clearFilters = () => {
    updateFilters('', 'all');
    scope.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  };

  const handleDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await api.deleteAccount(deleteTarget.id);
      toast.success('主号已删除');
      setDeleteTarget(null);
      void refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeleting(false);
    }
  };

  const targetRow = deleteTarget && rows.find(row => row.account.id === deleteTarget.id);
  const deleteDescription = deleteTarget
    ? `确定删除主号「${targetRow?.name || formatAccountDisplay(deleteTarget)}」及其全部外部数据吗？\n` +
      (targetRow?.count == null ? '该主号下的邮箱数量暂时未知。' : `该主号下有 ${targetRow.count} 个邮箱。`) +
      '如有「自用收藏」邮箱，系统会自动拦截删除。'
    : '';
  const retry = (
    <Button type="button" variant="outline" size="xs" disabled={refreshing} onClick={refresh}>
      {refreshing ? '刷新中…' : '重试'}
    </Button>
  );
  const domainFailed = domainState === 'failed' || Boolean(domainsError);
  const waitingForHealth = filter === 'attention' && domainState === 'loading';

  useAccountsReturnPosition(sessionGen, search, !loading && !waitingForHealth);

  return (
    <BlurFade className="console-accounts-scope" duration={0.16}>
      <PageTopbar
        title="主号管理"
        actions={
          <>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="hidden h-[30px] rounded-[7px] px-2.5 text-[12px] sm:inline-flex"
              onClick={refresh}
              disabled={refreshing}
              aria-label="刷新主号列表"
            >
              <RefreshCw className={refreshing ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} />
              刷新
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="hidden h-[30px] rounded-[7px] px-2.5 text-[12px] sm:inline-flex"
              disabled={helperUnavailable}
              aria-busy={modals.slowTrigger === 'topbar-onboard' || undefined}
              aria-disabled={
                modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-onboard'
                  ? true
                  : undefined
              }
              onClick={() => void modals.open('onboard', 'topbar-onboard')}
            >
              {modals.slowTrigger === 'topbar-onboard' ? (
                <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
              ) : (
                <Globe className="size-3.5" strokeWidth={1.7} />
              )}
              {modals.slowTrigger === 'topbar-onboard' ? '加载中…' : '接入新域名'}
            </Button>
            <Button
              type="button"
              size="xs"
              className="h-[30px] rounded-[7px] px-2 text-[12px] sm:px-2.5"
              aria-busy={modals.slowTrigger === 'topbar-account' || undefined}
              aria-disabled={
                modals.slowTrigger !== null && modals.slowTrigger !== 'topbar-account'
                  ? true
                  : undefined
              }
              onClick={() => openAccount(null, 'topbar-account')}
            >
              {modals.slowTrigger === 'topbar-account' ? (
                <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.75} />
              ) : (
                <Plus className="size-3.5 max-[360px]:hidden" strokeWidth={1.75} />
              )}
              {modals.slowTrigger === 'topbar-account' ? '加载中…' : '连接已有邮箱'}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  className="size-[30px] rounded-[7px] sm:hidden"
                  aria-label="更多主号操作"
                  aria-busy={modals.slowTrigger === 'mobile-menu' || undefined}
                >
                  {modals.slowTrigger === 'mobile-menu' ? (
                    <Loader2 className="size-3.5 motion-safe:animate-spin" strokeWidth={1.7} />
                  ) : (
                    <MoreHorizontal className="size-4" strokeWidth={1.7} />
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent {...menuProps} className="w-40">
                <DropdownMenuItem
                  disabled={helperUnavailable}
                  onSelect={() => {
                    pendingOnboard.current = true;
                  }}
                >
                  <Globe className="size-3.5" />
                  接入新域名
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={refresh} disabled={refreshing}>
                  <RefreshCw className="size-3.5" />
                  {refreshing ? '刷新中…' : '刷新主号列表'}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />

      <span role="status" className="sr-only">
        {modals.slowTrigger ? '正在加载弹窗…' : domainState === 'loading' ? '正在获取域名状态…' : ''}
      </span>
      {(listError || domainFailed || helperUnavailable) && (
        <div className="accounts-page-notice" role="status">
          <div>
            {listError && (
              <>
                <p>{rows.length ? '主号列表更新失败，当前显示上次加载的数据。' : '主号列表加载失败'}</p>
                <p>{listErrorReason(listError)}</p>
              </>
            )}
            {domainFailed && <p>域名状态获取失败，部分收件通道待确认。</p>}
            {helperUnavailable && <p>域名管理服务暂不可用</p>}
          </div>
          {retry}
        </div>
      )}

      {loading ? (
        <div className="accounts-page-state" role="status">正在加载主号…</div>
      ) : !rows.length ? (
        !listError && (
          <div className="accounts-page-state">
            <p>暂未添加主号</p>
            <Button
              type="button"
              size="sm"
              aria-busy={modals.slowTrigger === 'empty-account' || undefined}
              onClick={() => openAccount(null, 'empty-account')}
            >
              {modals.slowTrigger === 'empty-account' ? (
                <Loader2 className="size-4 motion-safe:animate-spin" />
              ) : (
                <Plus className="size-4" />
              )}
              {modals.slowTrigger === 'empty-account' ? '加载中…' : '连接已有邮箱'}
            </Button>
          </div>
        )
      ) : (
        <div ref={scope} className="flex min-w-0 flex-col gap-[16px]">
          <AccountToolbar
            rows={rows}
            filter={filter}
            onFilterChange={(value) => updateFilters(query, value)}
            query={query}
            onQueryChange={(value) => updateFilters(value, filter)}
          />
          {visibleRows.length ? (
            <AccountList
              rows={visibleRows}
              syncingIds={syncingIds}
              onSync={sync}
              onEdit={openAccount}
              onDelete={requestDelete}
              onRelay={openRelay}
            />
          ) : (
            <div className="accounts-page-state">
              <p role="status">
                {waitingForHealth ? '正在确认收件状态…'
                  : keyword ? '未找到匹配的主号'
                  : filter === 'attention' && !domainFailed ? '暂无需关注的主号'
                  : filter === 'custom' ? '暂无自建域名主号'
                  : filter === 'icloud' ? '暂无 iCloud 主号'
                  : '当前筛选下暂无主号'}
              </p>
              <Button type="button" variant="outline" size="xs" onClick={clearFilters}>
                清空筛选和搜索
              </Button>
            </div>
          )}
        </div>
      )}

      {modals.loaded.onboard && (
        <modals.loaded.onboard
          open={modals.openKey === 'onboard'}
          mailHost={mailHost}
          onOpenChange={(open) => modals.onOpenChange('onboard', open)}
          onSuccess={refresh}
        />
      )}
      {modals.loaded.account && (
        <modals.loaded.account
          open={modals.openKey === 'account'}
          editing={editingAccount}
          defaultMailHost={mailHost}
          onOpenChange={(open) => modals.onOpenChange('account', open)}
          onSuccess={refresh}
        />
      )}
      {modals.loaded.relay && (
        <modals.loaded.relay
          open={modals.openKey === 'relay'}
          accountId={maddyTarget?.id ?? 0}
          boundTarget={domainState === 'ready' && usesLocalRelay(maddyTarget, mailHost)
            ? maddyTarget?.imap_username || '已配置' : undefined}
          accountEmail={maddyTarget ? maddyTarget.email || formatAccountDisplay(maddyTarget) : ''}
          onOpenChange={(open) => modals.onOpenChange('relay', open)}
          onBound={refresh}
        />
      )}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={open => !open && !deleting && setDeleteTarget(null)}
        title="删除主号"
        description={deleteDescription}
        confirmLabel="删除主号"
        loading={deleting}
        destructive
        onConfirm={handleDelete}
      />
    </BlurFade>
  );
}
