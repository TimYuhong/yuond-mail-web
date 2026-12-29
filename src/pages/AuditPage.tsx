import { SlidingSegments } from '@/components/SlidingSegments';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { RefreshCw, RotateCcw, Search, SearchX, ShieldCheck, X } from 'lucide-react';
import { toast } from 'sonner';
import { useSearchParams } from 'react-router-dom';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { StatusDot, type StatusDotTone } from '../components/MailBadges';
import { InlineCopyButton } from '../components/InlineCopyButton';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import type { AuditEntry } from '../lib/types';
import './console-layout.css';

const PAGE_LIMIT = 40;
const AUDIT_TABLE_ID = 'audit-table-panel';

interface AuditPageData {
  serverFiltered: boolean;
  since: number;
  page: number;
  items: AuditEntry[];
  total: number;
  hasMore: boolean;
}

const EMPTY_ITEMS: AuditEntry[] = [];

const RESULT_FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'success', label: '成功' },
  { value: 'failure', label: '失败' },
] as const;

type ResultFilter = (typeof RESULT_FILTERS)[number]['value'];

const ACTION_LABELS: Record<string, string> = {
  create: '创建',
  update: '更新',
  toggle: '切换状态',
  alias_create_now: '自动创建隐藏邮箱',
  alias_auto_create_keys_ack: '确认自动创建凭证',
  alias_auto_create_keys_read: '读取自动创建凭证',
  apple_session_clear: '退出 Apple 登录',
  login: '管理员登录',
  auth_login: '管理员登录',
  logout: '管理员登出',
  auth_logout: '管理员登出',
  change_password: '修改管理员密码',
  auth_change_password: '修改管理员密码',
  password_change: '修改管理员密码',
  update_password: '修改管理员密码',
  account_create: '创建主号',
  create_account: '创建主号',
  account_update: '更新主号',
  update_account: '更新主号',
  account_delete: '删除主号',
  delete_account: '删除主号',
  delete: '删除',
  account_sync: '同步主号',
  sync_account: '同步主号',
  sync: '同步主号',
  alias_create: '创建隐私邮箱',
  create_alias: '创建隐私邮箱',
  alias_update: '更新隐私邮箱',
  update_alias: '更新隐私邮箱',
  alias_delete: '删除隐私邮箱',
  delete_alias: '删除隐私邮箱',
  alias_rotate_key: '轮换 API Key',
  rotate_alias_key: '轮换 API Key',
  alias_rotate_credentials: '轮换整套凭证',
  rotate_alias_credentials: '轮换整套凭证',
  rotate_key: '轮换 API Key',
  rotate_credentials: '轮换整套凭证',
  aliases_random: '随机生成隐私邮箱',
  create_random_aliases: '随机生成隐私邮箱',
  create_random: '随机生成隐私邮箱',
  random_aliases: '随机生成隐私邮箱',
  auto_creation_update: '更新自动创建任务',
  update_auto_creation: '更新自动创建任务',
  aliases_auto_create: '更新自动创建任务',
  alias_auto_create_set: '设置自动创建任务',
  vault_add: '移入自用收藏',
  add_to_vault: '移入自用收藏',
  vault_update: '修改自用备注',
  update_vault_note: '修改自用备注',
  vault_remove: '移出自用收藏',
  remove_from_vault: '移出自用收藏',
  vault_purge: '永久删除自用邮箱',
  purge_vaulted_alias: '永久删除自用邮箱',
  vault_batch_delete: '批量永久删除自用邮箱',
  batch_delete_vault: '批量永久删除自用邮箱',
  domain_create: '接入域名',
  create_domain: '接入域名',
  check_domain_mx: '检查域名 MX',
  apple_auth: 'Apple 登录',
  apple_auth_start: 'Apple 登录',
  apple_login: 'Apple 登录',
  apple_verify: 'Apple 双重认证',
  apple_auth_verify: 'Apple 双重认证',
  apple_logout: '退出 Apple 登录',
  apple_auth_clear: '退出 Apple 登录',
  apple_auth_logout: '退出 Apple 登录',
  apple_sync: '同步 Apple 隐藏邮箱',
  sync_apple_aliases: '同步 Apple 隐藏邮箱',
  sync_hme_aliases: '同步隐藏邮箱',
  sync_hidden_aliases: '同步隐藏邮箱',
};

const RESOURCE_LABELS: Record<string, string> = {
  account: '主号',
  accounts: '主号',
  alias: '隐私邮箱',
  aliases: '隐私邮箱',
  vault: '自用收藏',
  domain: '域名',
  domains: '域名',
  admin: '管理员',
  session: '会话',
  auth: '认证',
  apple: 'Apple 会话',
  auto: '自动创建',
  mailbox: '邮箱',
  log: '日志',
  logs: '日志',
  system: '系统',
};

function normalizeKey(raw?: string | null): string {
  return (raw || '')
    .trim()
    .toLowerCase()
    .replace(/[.:/\s-]+/g, '_')
    .replace(/__+/g, '_');
}

function actionLabel(action?: string, resourceType?: string): string {
  const raw = (action || '').trim();
  if (!raw) return '—';
  const key = normalizeKey(raw);
  const candidates = [
    key,
    key.replace(/^api_/, ''),
    key.replace(/^(auth|admin)_/, ''),
    key.replace(/^accounts?_/, 'account_').replace(/^aliases?_/, 'alias_'),
  ];
  if (key === 'create' || key === 'update' || key === 'delete') {
    return ACTION_LABELS[key] + (resourceType ? resourceLabel(resourceType) : '');
  }
  for (const candidate of candidates) {
    if (candidate !== 'toggle' && ACTION_LABELS[candidate]) return ACTION_LABELS[candidate];
  }
  // toggle 不猜启用或停用，仅按资源种类补充上下文。
  if (key === 'toggle' || key === 'toggle_status' || key === 'switch_status') {
    const resource = resourceLabel(resourceType);
    return resource === '—' ? '切换状态' : `切换${resource}状态`;
  }
  return raw;
}

function revealAuditFirstRow(panel: HTMLElement | null) {
  if (!panel) return;
  const row = panel.querySelector<HTMLElement>(
    '[data-slot="table-body"] [data-slot="table-row"]:not(.audit-row-state)'
  );
  const anchor = row ?? panel;
  const gap = 8;
  const bars = document.querySelectorAll<HTMLElement>(
    '[data-r51-shell-topbar="true"], .console-audit-scope .op-toolbar-strip'
  );

  let scroller: HTMLElement | null = panel.parentElement;
  while (scroller) {
    const style = window.getComputedStyle(scroller);
    if (/(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight + 1) break;
    scroller = scroller.parentElement;
  }

  if (scroller) {
    const scrollerRect = scroller.getBoundingClientRect();
    let stickyTop = 0;
    bars.forEach((el) => {
      const style = window.getComputedStyle(el);
      if (style.position !== 'sticky' && style.position !== 'fixed') return;
      const rect = el.getBoundingClientRect();
      if (rect.top <= scrollerRect.top + 2 && rect.bottom > scrollerRect.top) {
        stickyTop = Math.max(stickyTop, rect.bottom - scrollerRect.top);
      }
    });
    const delta = anchor.getBoundingClientRect().top - (scrollerRect.top + stickyTop + gap);
    if (Math.abs(delta) > 1) scroller.scrollTop += delta;
    return;
  }

  let stickyBottom = 0;
  bars.forEach((el) => {
    const style = window.getComputedStyle(el);
    if (style.position !== 'sticky' && style.position !== 'fixed') return;
    stickyBottom = Math.max(stickyBottom, el.getBoundingClientRect().bottom);
  });
  const delta = anchor.getBoundingClientRect().top - (stickyBottom + gap);
  if (Math.abs(delta) > 1) window.scrollBy({ top: delta, left: 0, behavior: 'auto' });
}

function resourceLabel(type?: string): string {
  const raw = (type || '').trim();
  if (!raw) return '—';
  const key = raw.toLowerCase().split(/[._]/)[0] || raw.toLowerCase();
  return RESOURCE_LABELS[key] || raw;
}

function formatResource(row: AuditEntry): string {
  const type = resourceLabel(row.resource_type);
  const id = row.resource_id;
  const hasId = id !== undefined && id !== null && id !== '';
  if (type === '—' && !hasId) return '—';
  if (!hasId) return type;
  return type === '—' ? `#${id}` : `${type} #${id}`;
}

function resultInfo(result?: string): {
  label: string;
  tone: StatusDotTone;
  bucket: 'success' | 'failure' | 'other';
} {
  const key = normalizeKey(result);
  if (['success', 'ok', 'succeeded', 'true', 'allow', 'allowed'].includes(key)) {
    return { label: '成功', tone: 'ok', bucket: 'success' };
  }
  if (['failure', 'failed', 'error', 'denied', 'forbidden', 'false'].includes(key)) {
    return { label: '失败', tone: 'err', bucket: 'failure' };
  }
  return { label: result?.trim() || '—', tone: 'muted', bucket: 'other' };
}

export function AuditPage() {
  const [result, setResult] = useState<AuditPageData | null>(null);
  const [loadingPage, setLoadingPage] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [failedPage, setFailedPage] = useState<number | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const resultParam = searchParams.get('result');
  const resultFilter: ResultFilter = RESULT_FILTERS.some((opt) => opt.value === resultParam)
    ? (resultParam as ResultFilter)
    : 'all';
  const urlQuery = searchParams.get('q') ?? '';
  const daysParam = searchParams.get('days');
  const days = daysParam === '1' || daysParam === '7' || daysParam === '30' ? Number(daysParam) : 0;
  const parsedPage = Number.parseInt(searchParams.get('page') ?? '', 10);
  const pageParam = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 0;
  const [filterInput, setFilterInput] = useState(urlQuery);

  const updateParams = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams);
      if ('q' in patch || 'result' in patch || 'days' in patch) next.delete('page');
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === '') next.delete(key);
        else next.set(key, value);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  useEffect(() => {
    setFilterInput((cur) => (cur.trim() === urlQuery.trim() ? cur : urlQuery));
  }, [urlQuery]);

  useEffect(() => {
    const next = filterInput.trim();
    if (next === urlQuery.trim()) return;
    const timer = window.setTimeout(() => {
      updateParams({ q: next });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [filterInput, urlQuery, updateParams]);

  const reqSeqRef = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const pendingRevealRef = useRef(false);
  const tablePanelRef = useRef<HTMLDivElement | null>(null);
  const filterTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const items = result?.items ?? EMPTY_ITEMS;
  const committedPage = result?.page ?? 0;
  const total = result?.total ?? 0;
  const hasMore = result?.hasMore ?? false;
  const loading = loadingPage !== null;

  const loadPage = useCallback(async (targetPage: number, reveal = false) => {
    const seq = ++reqSeqRef.current;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setLoadingPage(targetPage);
    setLoadError(null);
    try {
      const filters = new URLSearchParams();
      const since = days ? Date.now() - days * 86_400_000 : 0;
      if (since) filters.set('since', new Date(since).toISOString());
      const q = urlQuery.trim().toLowerCase();
      if (resultFilter !== 'all') filters.set('result', resultFilter);
      if (q) {
        filters.set('q', q);
        // Generic events use a separate resource column in the Go audit log.
        for (const resource of ['account', 'alias']) {
          for (const action of ['create', 'update', 'delete', 'toggle']) {
            if (actionLabel(action, resource).includes(q)) filters.append('event', `${resource}:${action}`);
          }
        }
        for (const [param, labels] of [['action', ACTION_LABELS], ['resource', RESOURCE_LABELS]] as const) {
          for (const [key, label] of Object.entries(labels)) {
            if (label.toLowerCase().includes(q)) filters.append(param, key);
          }
        }
      }
      const res = await api.listAudit(PAGE_LIMIT, targetPage * PAGE_LIMIT, filters, controller.signal);
      if (seq !== reqSeqRef.current) return;
      pendingRevealRef.current = reveal;
      setResult({
        page: targetPage,
        since,
        serverFiltered: res.serverFiltered,
        items: res.items,
        total: res.pagination.total || res.items.length,
        hasMore: Boolean(res.pagination.has_more),
      });
      setFailedPage(null);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      const message = err instanceof Error && err.message ? err.message : '加载审计日志失败';
      setLoadError(message);
      setFailedPage(targetPage);
      toast.error(message);
    } finally {
      if (seq === reqSeqRef.current) setLoadingPage(null);
    }
  }, [urlQuery, resultFilter, days]);

  useLayoutEffect(() => { setResult(null); setLoadError(null); }, [loadPage]);

  useEffect(() => {
    void loadPage(pageParam, pageParam > 0);
    return () => {
      reqSeqRef.current++;
      activeRequest.current?.abort();
    };
  }, [loadPage, pageParam]);

  useLayoutEffect(() => {
    if (!result || !pendingRevealRef.current) return;
    pendingRevealRef.current = false;
    revealAuditFirstRow(tablePanelRef.current);
  }, [result]);

  const goToPage = (targetPage: number) => {
    if (loading || !result || targetPage < 0) return;
    updateParams({ page: targetPage > 0 ? String(targetPage) : null });
  };

  const retryLoad = () => {
    if (failedPage !== null) {
      void loadPage(failedPage, failedPage !== committedPage);
      return;
    }
    void loadPage(committedPage);
  };

  const hasLocalFilter = days > 0 || resultFilter !== 'all' || Boolean(filterInput.trim());

  const visibleItems = useMemo(() => {
    if (result?.serverFiltered) return items;
    const q = filterInput.trim().toLowerCase();
    return items.filter((row) => {
      if (result?.since && !(Date.parse(row.created_at ?? '') >= result.since)) return false;
      if (resultFilter !== 'all') {
        const bucket = resultInfo(row.result).bucket;
        if (bucket !== resultFilter) return false;
      }
      if (!q) return true;
      const haystack = [
        row.username,
        row.action,
        actionLabel(row.action, row.resource_type),
        formatResource(row),
        row.request_id,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [items, resultFilter, filterInput, result]);

  const clearLocalFilters = () => {
    setFilterInput('');
    updateParams({ q: null, result: null, days: null });
  };

  const handleFilterKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIndex = (index + 1) % RESULT_FILTERS.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIndex = (index - 1 + RESULT_FILTERS.length) % RESULT_FILTERS.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = RESULT_FILTERS.length - 1;
    }
    if (nextIndex < 0) return;
    e.preventDefault();
    updateParams({ result: RESULT_FILTERS[nextIndex].value === 'all' ? null : RESULT_FILTERS[nextIndex].value });
    filterTabRefs.current[nextIndex]?.focus();
  };

  const rangeStart = items.length > 0 ? committedPage * PAGE_LIMIT + 1 : 0;
  const rangeEnd = items.length > 0 ? committedPage * PAGE_LIMIT + items.length : 0;
  const failedPageNumber = (failedPage ?? committedPage) + 1;

  return (
    <BlurFade duration={0.25} offset={3} blur="2px" className="console-audit-scope console-flush-page">
      <PageTopbar
        flush
        title="操作审计"
        badge={result && <span className="console-topbar-count">{total} 条</span>}
        actions={
          <>
            {hasLocalFilter ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-[30px] rounded-[7px] px-2 text-[12px] text-[var(--op-text-2)] hover:text-[var(--op-text-1)]"
                onClick={clearLocalFilters}
                aria-label="重置筛选"
              >
                <RotateCcw className="size-3.5" strokeWidth={1.7} />
                <span className="hidden md:inline">重置筛选</span>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-[30px] rounded-[7px] px-2.5 text-[12px]"
              onClick={() => void loadPage(committedPage)}
              disabled={loading}
              aria-label="刷新审计记录"
            >
              <RefreshCw
                className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
                strokeWidth={1.7}
              />
              <span className="hidden sm:inline">刷新</span>
            </Button>
          </>
        }
      />

      {/* Flush Level-2 Toolbar Strip */}
      <div className="op-toolbar-strip">
        <div className="console-audit-filter-row">
          <div className="relative flex min-w-0 flex-1 items-center sm:max-w-[360px]">
            <Search
              className="pointer-events-none absolute left-2.5 size-3.5"
              strokeWidth={1.7}
              style={{ color: 'var(--op-text-3)' }}
            />
            <Input
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
              maxLength={192} placeholder="筛选操作、管理员、对象或请求编号…"
              aria-label="筛选审计记录"
              className="console-toolbar-input pl-8 pr-8"
            />
            {filterInput ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="absolute right-1"
                onClick={() => {
                  setFilterInput('');
                  updateParams({ q: null });
                }}
                aria-label="清空搜索"
              >
                <X className="size-3.5" strokeWidth={1.7} />
              </Button>
            ) : null}
          </div>

          <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
            <select aria-label="审计时间范围" className="ym-period" value={days}
              onChange={event => updateParams({ days: event.target.value === '0' ? null : event.target.value })}>
              <option value={0}>全部时间</option>
              <option value={1}>近 24 小时</option>
              <option value={7}>近 7 天</option>
              <option value={30}>近 30 天</option>
            </select>
            <span className="ym-scope" role="status">
              {loading || filterInput.trim() !== urlQuery.trim() ? '筛选中…' : !result ? '范围未确认'
                : result.serverFiltered ? `跨页匹配 ${total} 条` : `仅本页 · ${visibleItems.length} / ${items.length} 条`}
            </span>
            <SlidingSegments
              selection={resultFilter}
              role="radiogroup"
              aria-label="按执行结果筛选"
              className="op-seg-tabs"
            >
              {RESULT_FILTERS.map((opt, idx) => {
                const active = resultFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      filterTabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-controls={AUDIT_TABLE_ID}
                    tabIndex={active ? 0 : -1}
                    data-active={active ? 'true' : 'false'}
                    className="op-seg-tab"
                    onClick={() =>
                      updateParams({ result: opt.value === 'all' ? null : opt.value })
                    }
                    onKeyDown={(e) => handleFilterKeyDown(e, idx)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </SlidingSegments>
          </div>
        </div>
      </div>

      {/* Full-Bleed High-Density Audit Table */}
      <div
        id={AUDIT_TABLE_ID}
        ref={tablePanelRef}
        aria-busy={loading}
        className="console-audit-table console-flush-table"
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="audit-col-time whitespace-nowrap">时间</TableHead>
              <TableHead className="audit-col-user whitespace-nowrap">管理员</TableHead>
              <TableHead className="audit-col-action">操作</TableHead>
              <TableHead className="audit-col-resource whitespace-nowrap">对象</TableHead>
              <TableHead className="audit-col-result whitespace-nowrap">结果</TableHead>
              <TableHead className="audit-col-reqid whitespace-nowrap">请求编号</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {result === null && loadError ? (
              <TableRow className="audit-row-state">
                <TableCell colSpan={6} className="py-16 text-center text-[13px]">
                  <div className="flex flex-col items-center gap-2">
                    <span role="alert" className="max-w-full break-all whitespace-normal">
                      {loadError}
                    </span>
                    <Button type="button" variant="outline" size="xs" onClick={retryLoad}>
                      重试
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : result === null ? (
              Array.from({ length: 8 }).map((_, i) => (
                <TableRow key={i} className="audit-row-state">
                  <TableCell colSpan={6} className="px-5 py-3">
                    <Skeleton className="h-4 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : visibleItems.length === 0 ? (
              <TableRow className="audit-row-state">
                <TableCell colSpan={6} className="p-0">
                  {hasLocalFilter ? (
                    <ConsoleEmptyState
                      icon={<SearchX className="size-5" strokeWidth={1.7} />}
                      title="当前筛选无匹配记录"
                      description={result.serverFiltered
                        ? '已检索全部记录，可更改关键词或重置筛选。'
                        : '旧版服务仅筛选本页，其他页可能仍有匹配记录。'}
                      actions={
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="h-7 rounded-[7px] px-2.5 text-[12px]"
                          onClick={clearLocalFilters}
                        >
                          <RotateCcw className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
                          重置筛选
                        </Button>
                      }
                    />
                  ) : (
                    <ConsoleEmptyState
                      icon={<ShieldCheck className="size-5" strokeWidth={1.7} />}
                      title="暂无操作审计记录"
                      description="系统会自动记录账号、别名与安全变更，产生操作后会显示在这里。"
                      actions={
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="h-7 rounded-[7px] px-2.5 text-[12px]"
                          onClick={() => void loadPage(pageParam)}
                        >
                          <RefreshCw className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
                          立即刷新
                        </Button>
                      }
                    />
                  )}
                </TableCell>
              </TableRow>
            ) : (
              visibleItems.map((row, idx) => {
                const result = resultInfo(row.result);
                const formattedResource = formatResource(row);
                return (
                  <TableRow key={`${row.id}-${idx}`} style={{ contentVisibility: 'auto' }}>
                    <TableCell
                      className="audit-col-time console-mono py-2.5 text-[12px] whitespace-nowrap"
                      style={{ color: 'var(--op-text-3)' }}
                    >
                      {formatShortTime(row.created_at)}
                    </TableCell>

                    <TableCell
                      className="audit-col-user py-2.5 text-[12.5px]"
                      style={{ color: 'var(--op-text-1)' }}
                      title={row.username || undefined}
                    >
                      <span className="audit-field-label">管理员</span>
                      <span className="font-medium">{row.username || '—'}</span>
                    </TableCell>

                    <TableCell
                      className="audit-col-action py-2.5 text-[12.5px] font-medium whitespace-normal"
                      style={{ color: 'var(--op-text-1)' }}
                      title={row.action || undefined}
                    >
                      {actionLabel(row.action, row.resource_type)}
                    </TableCell>

                    <TableCell className="audit-col-resource py-2.5 text-[12px] whitespace-nowrap">
                      <span className="audit-field-label">对象</span>
                      {formattedResource !== '—' ? (
                        <span
                          className="console-mono inline-block max-w-full truncate rounded-[5px] px-1.5 py-0.5 text-[11.5px]"
                          style={{
                            backgroundColor: 'var(--op-recessed)',
                            color: 'var(--op-text-2)',
                          }}
                          title={formattedResource}
                        >
                          {formattedResource}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--op-text-3)' }}>—</span>
                      )}
                    </TableCell>

                    <TableCell className="audit-col-result py-2.5 whitespace-nowrap">
                      <StatusDot tone={result.tone} label={result.label} className="text-[12px]" />
                    </TableCell>

                    <TableCell className="audit-col-reqid py-2.5 text-[11.5px] whitespace-normal">
                      <span className="audit-field-label shrink-0">编号</span>
                      {row.request_id ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <InlineCopyButton
                              value={row.request_id}
                              title=""
                              label={`复制请求编号 ${row.request_id}`}
                              text={<span className="min-w-0 break-all">{row.request_id}</span>}
                              variant="link"
                              className="console-mono inline-flex h-auto min-h-7 max-w-full min-w-0 items-start justify-start gap-1 py-1 whitespace-normal text-left text-[11.5px] leading-snug font-normal text-[var(--op-text-2)] hover:text-[var(--op-text-1)] has-[>svg]:px-0 [&>svg]:order-last [&>svg]:mt-0.5 [&>svg]:size-3 [&>svg]:opacity-65"
                            />
                          </TooltipTrigger>
                          <TooltipContent className="max-w-[320px] break-all">
                            {row.request_id} · 点击复制
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        <span style={{ color: 'var(--op-text-3)' }}>—</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Flush Sticky Bottom Pagination Footer */}
      <footer
        className="op-table-footer flex flex-wrap items-center justify-between gap-2 text-[12px]"
        style={{ color: 'var(--op-text-3)' }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="tabular-nums">
            {result
              ? `${items.length > 0 ? `显示 ${rangeStart} - ${rangeEnd} 条，` : ''}共 ${total} 条 · 第 ${committedPage + 1} 页`
              : loadError
                ? '加载失败'
                : '加载中…'}
            {result && !result.serverFiltered && hasLocalFilter ? `（本页筛选 ${visibleItems.length} 条）` : ''}
            {loadingPage !== null && result
              ? ` · 正在读取第 ${loadingPage + 1} 页…`
              : ''}
          </span>
          {loadError && result ? (
            <>
              <span
                role="alert"
                className="break-all"
                style={{ color: 'var(--op-status-err-text)' }}
              >
                读取第 {failedPageNumber} 页失败
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-6 rounded-[6px] px-2 text-[11.5px]"
                onClick={retryLoad}
              >
                重试
              </Button>
            </>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-7 rounded-[7px] px-2.5 text-[12px]"
            disabled={loading || !result || committedPage === 0}
            onClick={() => goToPage(committedPage - 1)}
          >
            上一页
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-7 rounded-[7px] px-2.5 text-[12px]"
            disabled={loading || !result || !hasMore}
            onClick={() => goToPage(committedPage + 1)}
          >
            下一页
          </Button>
        </div>
      </footer>
    </BlurFade>
  );
}
