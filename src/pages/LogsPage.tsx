import { SlidingSegments } from '@/components/SlidingSegments';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ListFilter, RefreshCw, RotateCcw, ScrollText, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { useSearchParams } from 'react-router-dom';
import { ConsoleEmptyState } from '../components/ConsoleEmptyState';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { SearchableSelect } from '@/design-system/patterns';
import { InlineCopyButton } from '../components/InlineCopyButton';
import { PageTopbar } from '../context/TopbarContext';
import { api } from '../lib/api';
import { formatAccountDisplay, formatShortTime } from '../lib/format';
import type { Account, LogEntry } from '../lib/types';
import './console-layout.css';

const PAGE_SIZE = 50;
const LOGS_TABLE_ID = 'logs-table-panel';

const LEVEL_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'error', label: '错误' },
  { value: 'warn', label: '警告' },
  { value: 'info', label: '信息' },
  { value: 'debug', label: '调试' },
] as const;

type LogDotKind = 'err' | 'warn' | 'info' | 'debug';

function levelInfo(level?: string): {
  label: string;
  dotKind: LogDotKind;
  textColor: string;
} {
  const raw = (level || '').trim();
  const key = raw.toLowerCase();
  if (['error', 'err', 'fatal', 'panic', 'critical', 'crit'].includes(key)) {
    return {
      label: raw ? raw.toUpperCase() : 'ERROR',
      dotKind: 'err',
      textColor: 'var(--op-status-err-text)',
    };
  }
  if (['warn', 'warning'].includes(key)) {
    return {
      label: raw ? raw.toUpperCase() : 'WARN',
      dotKind: 'warn',
      textColor: 'var(--op-status-warn-text)',
    };
  }
  if (['info', 'information', 'notice'].includes(key)) {
    return {
      label: raw ? raw.toUpperCase() : 'INFO',
      dotKind: 'info',
      textColor: 'var(--op-text-1)',
    };
  }
  if (['debug', 'trace', 'verbose'].includes(key)) {
    return {
      label: raw ? raw.toUpperCase() : 'DEBUG',
      dotKind: 'debug',
      textColor: 'var(--op-text-3)',
    };
  }
  return {
    label: raw ? raw.toUpperCase() : '—',
    dotKind: 'debug',
    textColor: 'var(--op-text-3)',
  };
}

function getLocalTimeZoneLabel(): string {
  const offset = -new Date().getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  const offsetLabel = `UTC${sign}${hh}:${mm}`;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone ? `${zone}（${offsetLabel}）` : offsetLabel;
}

function formatLocalDateTime(value?: string | null): string {
  if (!value) return '—';
  const raw = String(value).trim();
  if (!raw) return '—';
  const dt = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T'));
  if (Number.isNaN(dt.getTime())) return raw;
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  const hh = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${dt.getFullYear()}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function formatLogSummary(attrs?: Record<string, unknown> | null): string {
  if (!attrs || typeof attrs !== 'object') return '';
  const parts: string[] = [];
  const method = attrs.method ?? attrs.http_method;
  const path = attrs.path ?? attrs.url ?? attrs.route;
  if (method && path) parts.push(`${String(method)} ${String(path)}`);
  else if (path) parts.push(String(path));

  const status = attrs.status ?? attrs.status_code ?? attrs.code;
  if (status !== undefined && status !== null && status !== '') parts.push(String(status));

  const dur = attrs.duration_ms ?? attrs.latency_ms ?? attrs.duration;
  if (dur !== undefined && dur !== null && dur !== '') {
    const raw = String(dur);
    parts.push(/ms|s$/i.test(raw) ? raw : `${raw}ms`);
  }

  if (parts.length > 0) return parts.join(' · ');

  const used = new Set([
    'method',
    'http_method',
    'path',
    'url',
    'route',
    'status',
    'status_code',
    'code',
    'duration_ms',
    'latency_ms',
    'duration',
  ]);
  for (const [k, v] of Object.entries(attrs)) {
    if (used.has(k) || v === null || v === undefined || v === '') continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      const s = String(v);
      if (s.length <= 48) parts.push(`${k}=${s}`);
    }
    if (parts.length >= 3) break;
  }
  return parts.join(' · ');
}

export function LogsPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [items, setItems] = useState<LogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const levelParam = searchParams.get('level');
  const level = LEVEL_OPTIONS.some((opt) => opt.value === levelParam)
    ? (levelParam as string)
    : 'all';
  const accountParam = searchParams.get('account');
  const accountId = accountParam && /^\d+$/.test(accountParam) ? accountParam : 'all';
  const parsedPage = Number.parseInt(searchParams.get('page') ?? '', 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 0;
  const activeQuery = (searchParams.get('q') ?? '').trim();
  const [queryInput, setQueryInput] = useState(activeQuery);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<string | null>(null);
  const pendingQuery = queryInput.trim() !== activeQuery;
  const [detailTarget, setDetailTarget] = useState<LogEntry | null>(null);
  const reqSeq = useRef(0);
  const loadedRef = useRef(false);
  const accountsReqRef = useRef<AbortController | null>(null);
  const levelTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tzLabel = useMemo(() => getLocalTimeZoneLabel(), []);

  const acctIdNum = accountId === 'all' ? null : Number(accountId);
  const hasActiveFilters =
    level !== 'all' ||
    accountId !== 'all' ||
    Boolean(queryInput.trim()) ||
    Boolean(activeQuery);

  const updateParams = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === '') next.delete(key);
        else next.set(key, value);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const setLevel = (value: string) =>
    updateParams({ level: value === 'all' ? null : value, page: null });

  const setAccountId = (value: string) =>
    updateParams({ account: value === 'all' ? null : value, page: null });

  const setPage = (updater: number | ((p: number) => number)) => {
    const next = typeof updater === 'function' ? updater(page) : updater;
    updateParams({ page: next > 0 ? String(next) : null });
  };

  const loadAccounts = useCallback(() => {
    accountsReqRef.current?.abort();
    const controller = new AbortController();
    accountsReqRef.current = controller;
    void api
      .listAccounts(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setAccounts(list);
      })
      .catch(() => null);
  }, []);

  useEffect(() => {
    loadAccounts();
    return () => {
      accountsReqRef.current?.abort();
      accountsReqRef.current = null;
    };
  }, [loadAccounts]);

  useEffect(() => {
    const next = queryInput.trim();
    if (next === activeQuery) return;
    const timer = window.setTimeout(() => {
      updateParams({ q: next, page: null });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [queryInput, activeQuery, updateParams]);

  useEffect(() => {
    setQueryInput((cur) => (cur.trim() === activeQuery ? cur : activeQuery));
  }, [activeQuery]);

  const loadLogs = useCallback(
    async (silent = false) => {
      if (pendingQuery) return;
      const seq = ++reqSeq.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.listLogs({
          level: level === 'all' ? undefined : level,
          query: activeQuery,
          accountId: acctIdNum,
          limit: PAGE_SIZE,
          offset: page * PAGE_SIZE,
        });
        if (seq !== reqSeq.current) return;
        loadedRef.current = true;
        setLoadError(null);
        setRefreshError(null);
        setLastSuccessAt(new Date().toISOString());
        setItems(res.items);
        setTotal(res.pagination.total || res.items.length);
        setHasMore(Boolean(res.pagination.has_more));
      } catch (err) {
        if (seq !== reqSeq.current) return;
        const error = err instanceof Error && err.message ? err.message : '加载日志失败';
        if (silent) {
          if (loadedRef.current) setRefreshError(error);
          return;
        }
        if (loadedRef.current) {
          // 保留已提交的结果和阅读位置，只标记更新失败。
          setRefreshError(error);
          toast.error(error);
          return;
        }
        setLoadError(error);
        setItems([]);
        setHasMore(false);
        setTotal(0);
        toast.error(error);
      } finally {
        if (seq === reqSeq.current) setLoading(false);
      }
    },
    [level, activeQuery, acctIdNum, page, pendingQuery]
  );

  useLayoutEffect(() => {
    loadedRef.current = false;
    setItems([]);
    setHasMore(false);
    setTotal(0);
    setLoading(true);
    setLoadError(null);
    setRefreshError(null);
    setLastSuccessAt(null);
    setDetailTarget(null);
    void loadLogs(false);
    return () => { reqSeq.current++; };
  }, [loadLogs]);

  useLayoutEffect(() => {
    if (!autoRefresh || loading) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      await loadLogs(true);
      if (cancelled) return;
      timer = window.setTimeout(tick, 5000);
    };
    timer = window.setTimeout(tick, 5000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [autoRefresh, loading, loadLogs]);

  const accountOptions = useMemo(
    () => [
      { value: 'all', label: '全部主号' },
      ...accounts.map((a) => ({ value: String(a.id), label: formatAccountDisplay(a) })),
    ],
    [accounts]
  );

  const accountMap = useMemo(() => {
    const map = new Map<number, Account>();
    for (const a of accounts) map.set(a.id, a);
    return map;
  }, [accounts]);

  const applyQueryNow = () => {
    updateParams({ q: queryInput.trim(), page: null });
  };

  const handleManualRefresh = () => {
    api.invalidateDirectory();
    loadAccounts();
    if (pendingQuery) applyQueryNow();
    else void loadLogs(false);
  };

  const clearQuery = () => {
    setQueryInput('');
    updateParams({ q: null, page: null });
  };

  const clearAllFilters = () => {
    setQueryInput('');
    updateParams({ level: null, account: null, q: null, page: null });
  };

  const handleLevelKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIndex = (index + 1) % LEVEL_OPTIONS.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIndex = (index - 1 + LEVEL_OPTIONS.length) % LEVEL_OPTIONS.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = LEVEL_OPTIONS.length - 1;
    }
    if (nextIndex < 0) return;
    e.preventDefault();
    const nextOption = LEVEL_OPTIONS[nextIndex];
    setLevel(nextOption.value);
    levelTabRefs.current[nextIndex]?.focus();
  };

  const detailAccountLabel = detailTarget
    ? detailTarget.account_id
      ? accountMap.has(Number(detailTarget.account_id))
        ? formatAccountDisplay(accountMap.get(Number(detailTarget.account_id)))
        : detailTarget.account_name || `#${detailTarget.account_id}`
      : detailTarget.account_name || '—'
    : '—';

  const detailMeta = detailTarget
    ? [
        {
          label: '时间',
          value: `${formatLocalDateTime(detailTarget.created_at)} · ${tzLabel}`,
          mono: true,
        },
        { label: '级别', value: levelInfo(detailTarget.level).label, mono: true },
        { label: '来源', value: detailTarget.source || '—', mono: true },
        { label: '主号', value: detailAccountLabel, mono: false },
        {
          label: '邮箱',
          value: detailTarget.address || detailTarget.account_email || '—',
          mono: true,
        },
        { label: '请求编号', value: detailTarget.request_id || '—', mono: true },
      ]
    : [];

  const detailJson = detailTarget
    ? {
        ...(detailTarget.attributes && typeof detailTarget.attributes === 'object'
          ? detailTarget.attributes
          : {}),
        ...(detailTarget.created_at ? { created_at: detailTarget.created_at } : {}),
      }
    : null;
  const attributesJson =
    detailJson && Object.keys(detailJson).length > 0 ? JSON.stringify(detailJson, null, 2) : '';

  const rangeStart = items.length > 0 ? page * PAGE_SIZE + 1 : 0;
  const rangeEnd = items.length > 0 ? page * PAGE_SIZE + items.length : 0;

  return (
    <BlurFade duration={0.25} offset={3} blur="2px" className="console-logs-scope console-flush-page">
      <PageTopbar
        flush
        title="全部日志"
        badge={(!loading || items.length > 0) && !loadError && (
          <span className="console-topbar-count">{total} 条</span>
        )}
        actions={
          <>
            <div className="hidden sm:flex">
              <label className="console-topbar-switch" title="自动刷新 (5s)">
                <Switch
                  checked={autoRefresh}
                  onCheckedChange={setAutoRefresh}
                  aria-label="自动刷新日志"
                />
                {autoRefresh ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-[var(--op-status-ok)]"
                    aria-hidden="true"
                  />
                ) : null}
                <span>自动 5s</span>
              </label>
            </div>

            {hasActiveFilters ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-[30px] rounded-[7px] px-2 text-[12px] text-[var(--op-text-2)] hover:text-[var(--op-text-1)]"
                onClick={clearAllFilters}
                aria-label="清空筛选"
              >
                <RotateCcw className="size-3.5" strokeWidth={1.7} />
                <span className="hidden md:inline">清空筛选</span>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-[30px] rounded-[7px] px-2.5 text-[12px]"
              onClick={handleManualRefresh}
              aria-label="刷新日志"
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
        <div className="console-logs-filter-row">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <form
              className="relative flex min-w-0 flex-1 items-center"
              onSubmit={(e) => {
                e.preventDefault();
                applyQueryNow();
              }}
            >
              <Search
                className="pointer-events-none absolute left-2.5 size-3.5"
                strokeWidth={1.7}
                style={{ color: 'var(--op-text-3)' }}
              />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜索日志消息、来源或关键字…"
                aria-label="搜索日志消息或来源"
                className="console-toolbar-input pl-8 pr-8"
              />
              {queryInput ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="absolute right-1"
                  onClick={clearQuery}
                  aria-label="清空搜索"
                >
                  <X className="size-3.5" strokeWidth={1.7} />
                </Button>
              ) : null}
            </form>

            <div className="console-logs-toolbar-select w-[132px] shrink-0 sm:w-[176px]">
              <SearchableSelect
                className="op-searchable-select"
                label="按主号筛选日志"
                options={accountOptions}
                value={accountId}
                onValueChange={(val: string) => setAccountId(val)}
                placeholder="全部主号"
              />
            </div>
          </div>

          <div className="console-logs-levels flex flex-wrap items-center justify-between gap-2">
            <SlidingSegments
              selection={level}
              role="radiogroup"
              aria-label="按日志级别筛选"
              className="op-seg-tabs overflow-x-auto"
            >
              {LEVEL_OPTIONS.map((opt, idx) => {
                const active = level === opt.value;
                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      levelTabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-controls={LOGS_TABLE_ID}
                    tabIndex={active ? 0 : -1}
                    data-active={active ? 'true' : 'false'}
                    className="op-seg-tab"
                    onClick={() => setLevel(opt.value)}
                    onKeyDown={(e) => handleLevelKeyDown(e, idx)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </SlidingSegments>

            <div className="sm:hidden">
              <label className="console-topbar-switch" title="自动刷新 (5s)">
                <Switch
                  checked={autoRefresh}
                  onCheckedChange={setAutoRefresh}
                  aria-label="自动刷新日志"
                />
                {autoRefresh ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-[var(--op-status-ok)]"
                    aria-hidden="true"
                  />
                ) : null}
                <span>自动刷新 · 5 秒</span>
              </label>
            </div>

            <span
              className="hidden shrink-0 text-[11.5px] xl:inline"
              style={{ color: 'var(--op-text-3)' }}
            >
              {autoRefresh ? '每 5 秒自动刷新' : '后台运行日志与错误追踪'}
            </span>
          </div>
        </div>
      </div>

      {/* Full-Bleed High-Density Log Table */}
      <div id={LOGS_TABLE_ID} className="console-logs-table console-flush-table">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead
                className="logs-col-time whitespace-nowrap"
                title={`本地时间 · ${tzLabel}`}
              >
                时间
              </TableHead>
              <TableHead className="logs-col-level whitespace-nowrap">级别</TableHead>
              <TableHead className="logs-col-source whitespace-nowrap">来源</TableHead>
              <TableHead className="logs-col-target whitespace-nowrap">主号 / 邮箱</TableHead>
              <TableHead className="logs-col-msg">消息</TableHead>
              <TableHead className="logs-col-reqid whitespace-nowrap">请求编号</TableHead>
              <TableHead className="logs-col-action text-right whitespace-nowrap">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && items.length === 0 ? (
              Array.from({ length: 10 }).map((_, i) => (
                <TableRow key={i} className="logs-row-state">
                  <TableCell colSpan={7} className="px-5 py-3">
                    <Skeleton className="h-4 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : loadError ? (
              <TableRow className="logs-row-state">
                <TableCell colSpan={7} className="py-16 text-center text-[13px]">
                  <div className="flex flex-col items-center gap-2">
                    <span role="alert" className="max-w-full break-all whitespace-normal">{loadError}</span>
                    <Button type="button" variant="outline" size="xs" onClick={() => void loadLogs(false)}>
                      重试
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ) : items.length === 0 ? (
              <TableRow className="logs-row-state">
                <TableCell colSpan={7} className="p-0">
                  {hasActiveFilters ? (
                    <ConsoleEmptyState
                      icon={<ListFilter className="size-5" strokeWidth={1.7} />}
                      title="当前筛选条件无匹配日志"
                      description="试试其他关键词，或重置级别和主号筛选。"
                      actions={
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="h-7 rounded-[7px] px-2.5 text-[12px]"
                          onClick={clearAllFilters}
                        >
                          <RotateCcw className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
                          重置筛选
                        </Button>
                      }
                    />
                  ) : (
                    <ConsoleEmptyState
                      icon={<ScrollText className="size-5" strokeWidth={1.7} />}
                      title="暂无后台运行日志"
                      description="收到新的同步或推送事件后，日志会显示在这里。"
                      actions={
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          className="h-7 rounded-[7px] px-2.5 text-[12px]"
                          onClick={handleManualRefresh}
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
              items.map((row, idx) => {
                const info = levelInfo(row.level);
                const targetLabel =
                  row.address ||
                  (row.account_id
                    ? accountMap.has(Number(row.account_id))
                      ? formatAccountDisplay(accountMap.get(Number(row.account_id)))
                      : row.account_name || row.account_email || `#${row.account_id}`
                    : row.account_name || row.account_email || '');
                const attrSummary = formatLogSummary(row.attributes);

                return (
                  <TableRow
                    key={`${row.id}-${idx}`}
                    style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 44px' }}
                  >
                    <TableCell
                      className="logs-col-time console-mono py-2.5 text-[12px] whitespace-nowrap"
                      style={{ color: 'var(--op-text-3)' }}
                    >
                      {formatShortTime(row.created_at)}
                    </TableCell>

                    <TableCell className="logs-col-level py-2.5 whitespace-nowrap">
                      <span
                        className="console-mono inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.02em]"
                        style={{ color: info.textColor }}
                      >
                        <span
                          className={`console-log-dot is-${info.dotKind}`}
                          aria-hidden="true"
                        />
                        <span>{info.label}</span>
                      </span>
                    </TableCell>

                    <TableCell
                      className="logs-col-source console-mono truncate py-2.5 text-[12px] whitespace-nowrap"
                      style={{ color: 'var(--op-text-2)' }}
                      title={row.source || undefined}
                    >
                      {row.source || '—'}
                    </TableCell>

                    <TableCell
                      className="logs-col-target truncate py-2.5 text-[12px] whitespace-nowrap"
                      style={{
                        color: targetLabel ? 'var(--op-text-2)' : 'var(--op-text-3)',
                        fontFamily: row.address ? 'var(--ds-font-mono)' : undefined,
                      }}
                      title={targetLabel || undefined}
                    >
                      {targetLabel ? (
                        <span
                          className="inline-block max-w-full truncate rounded-[5px] px-1.5 py-0.5 text-[11.5px]"
                          style={{
                            backgroundColor: 'var(--op-recessed)',
                            color: 'var(--op-text-2)',
                          }}
                        >
                          {targetLabel}
                        </span>
                      ) : (
                        '—'
                      )}
                    </TableCell>

                    <TableCell className="logs-col-msg py-2.5 whitespace-normal">
                      <button
                        type="button"
                        className="block w-full min-w-0 max-w-full cursor-pointer text-left text-[12.5px] leading-snug font-medium text-[var(--op-text-1)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--ds-border-focus)]"
                        onClick={() => setDetailTarget(row)}
                      >
                        <span
                          className="line-clamp-2 break-words"
                          style={{ overflowWrap: 'anywhere' }}
                        >
                          {row.message || '—'}
                        </span>
                      </button>
                      {attrSummary ? (
                        <span
                          className="console-mono mt-0.5 block truncate text-[11px]"
                          style={{ color: 'var(--op-text-3)' }}
                          title={attrSummary}
                        >
                          {attrSummary}
                        </span>
                      ) : null}
                      {row.source ? (
                        <span className="logs-source-inline console-mono" title={row.source}>
                          {row.source}
                        </span>
                      ) : null}
                    </TableCell>

                    <TableCell className="logs-col-reqid py-2.5 text-[11.5px] whitespace-nowrap">
                      {row.request_id ? (
                        <InlineCopyButton
                          value={row.request_id}
                          label={`${row.request_id} · 点击复制`}
                          text={<span className="min-w-0 truncate">{row.request_id}</span>}
                          variant="link"
                          className="console-mono inline-flex h-auto max-w-full min-w-0 items-center justify-start gap-1 p-0 text-left text-[11.5px] font-normal text-[var(--op-text-2)] hover:text-[var(--op-text-1)] has-[>svg]:px-0 [&>svg]:order-last [&>svg]:size-3 [&>svg]:opacity-65"
                        />
                      ) : (
                        <span style={{ color: 'var(--op-text-3)' }}>—</span>
                      )}
                    </TableCell>

                    <TableCell className="logs-col-action py-2.5 text-right whitespace-nowrap">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        className="h-6 rounded-[6px] px-2 text-[11.5px]"
                        onClick={() => setDetailTarget(row)}
                      >
                        详情
                      </Button>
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
            {loading && !items.length ? '加载中…' : loadError ? '加载失败' : items.length > 0
              ? `显示 ${rangeStart} - ${rangeEnd} 条，共 ${total} 条 · 第 ${page + 1} 页`
              : `共 ${total} 条 · 第 ${page + 1} 页`}
          </span>
          {refreshError ? (
            <>
              <span
                role="alert"
                className="break-all"
                title={refreshError}
                style={{ color: 'var(--op-status-err-text)' }}
              >
                更新失败{lastSuccessAt ? `，上次成功于 ${formatShortTime(lastSuccessAt)}` : ''}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="h-6 rounded-[6px] px-2 text-[11.5px]"
                onClick={() => void loadLogs(false)}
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
            disabled={loading || page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            上一页
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-7 rounded-[7px] px-2.5 text-[12px]"
            disabled={loading || !hasMore}
            onClick={() => setPage((p) => p + 1)}
          >
            下一页
          </Button>
        </div>
      </footer>

      <Dialog open={Boolean(detailTarget)} onOpenChange={(open) => !open && setDetailTarget(null)}>
        <DialogContent className="max-h-[88dvh] gap-3 overflow-y-auto p-4 sm:max-w-[620px] sm:p-5">
          <DialogHeader className="gap-1 pr-7 text-left">
            <DialogTitle className="text-[15px] leading-snug font-semibold">日志详情</DialogTitle>
            <DialogDescription className="text-[12px] leading-relaxed">
              完整的日志元数据与结构化属性，时间按本地时区显示，原始值保留在 JSON 中。
            </DialogDescription>
          </DialogHeader>
          {detailTarget ? (
            <div className="space-y-3">
              <dl className="console-detail-list text-[12px]">
                {detailMeta.map((meta) => (
                  <div key={meta.label} className="console-detail-row">
                    <dt className="console-detail-key">{meta.label}</dt>
                    <dd className={`console-detail-val ${meta.mono ? 'console-mono' : ''}`}>
                      {meta.value}
                    </dd>
                  </div>
                ))}
              </dl>

              <div className="console-detail-section">
                <p className="console-detail-label">消息</p>
                <p className="console-detail-message">{detailTarget.message || '—'}</p>
              </div>

              <div className="console-detail-section">
                <p className="console-detail-label">JSON 属性</p>
                <pre className="console-detail-json console-mono">{attributesJson || '—'}</pre>
              </div>

              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <InlineCopyButton
                  value={JSON.stringify(detailTarget, null, 2)}
                  label="复制日志"
                  text="复制日志"
                  className="h-8 gap-1.5 px-2.5 text-sm has-[>svg]:px-2.5"
                />
                <Button type="button" size="sm" onClick={() => setDetailTarget(null)}>
                  关闭
                </Button>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </BlurFade>
  );
}
