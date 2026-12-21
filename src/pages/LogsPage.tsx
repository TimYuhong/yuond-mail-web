import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, RefreshCw, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card, CardFooter } from '@/components/ui/card';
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
import JellyRadio from '@/components/JellyRadio';
import { SearchableSelect } from '@/design-system/patterns';
import { StatusPill } from '../components/MailBadges';
import { useAuth } from '../context/AuthContext';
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
];

function levelInfo(level?: string): {
  label: string;
  tone: 'danger' | 'warning' | 'blue' | 'neutral';
} {
  const raw = (level || '').trim();
  const key = raw.toLowerCase();
  if (['error', 'err', 'fatal', 'panic', 'critical', 'crit'].includes(key)) {
    return { label: raw ? raw.toUpperCase() : 'ERROR', tone: 'danger' };
  }
  if (['warn', 'warning'].includes(key)) {
    return { label: raw ? raw.toUpperCase() : 'WARN', tone: 'warning' };
  }
  if (['info', 'information', 'notice'].includes(key)) {
    return { label: raw ? raw.toUpperCase() : 'INFO', tone: 'blue' };
  }
  if (['debug', 'trace', 'verbose'].includes(key)) {
    return { label: raw ? raw.toUpperCase() : 'DEBUG', tone: 'neutral' };
  }
  return { label: raw ? raw.toUpperCase() : '—', tone: 'neutral' };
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
  const { copyWithFeedback } = useAuth();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [items, setItems] = useState<LogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [page, setPage] = useState(0);
  const [level, setLevel] = useState('all');
  const [accountId, setAccountId] = useState('all');
  const [queryInput, setQueryInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [loading, setLoading] = useState(true);
  const [detailTarget, setDetailTarget] = useState<LogEntry | null>(null);
  const reqSeq = useRef(0);

  const acctIdNum = accountId === 'all' ? null : Number(accountId);

  useEffect(() => {
    api
      .listAccounts()
      .then((list) => setAccounts(list))
      .catch(() => null);
  }, []);

  useEffect(() => {
    const next = queryInput.trim();
    if (next === activeQuery) return;
    const timer = window.setTimeout(() => {
      setActiveQuery(next);
      setPage(0);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [queryInput, activeQuery]);

  const loadLogs = useCallback(
    async (silent = false) => {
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
        setItems(res.items);
        setTotal(res.pagination.total || res.items.length);
        setHasMore(Boolean(res.pagination.has_more));
      } catch (err) {
        if (!silent && seq === reqSeq.current) {
          toast.error(err instanceof Error ? err.message : '加载日志失败');
        }
      } finally {
        if (seq === reqSeq.current) setLoading(false);
      }
    },
    [level, activeQuery, acctIdNum, page]
  );

  useEffect(() => {
    loadLogs(false);
  }, [loadLogs]);

  useEffect(() => {
    if (!autoRefresh) return;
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
  }, [autoRefresh, loadLogs]);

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
    setActiveQuery(queryInput.trim());
    setPage(0);
  };

  const clearQuery = () => {
    setQueryInput('');
    setActiveQuery('');
    setPage(0);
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
        { label: '时间', value: detailTarget.created_at || '—', mono: false },
        { label: '级别', value: levelInfo(detailTarget.level).label, mono: false },
        { label: '来源', value: detailTarget.source || '—', mono: false },
        { label: '主号', value: detailAccountLabel, mono: false },
        {
          label: '邮箱',
          value: detailTarget.address || detailTarget.account_email || '—',
          mono: true,
        },
        { label: '请求编号', value: detailTarget.request_id || '—', mono: true },
      ]
    : [];

  const attributesJson =
    detailTarget?.attributes && Object.keys(detailTarget.attributes).length > 0
      ? JSON.stringify(detailTarget.attributes, null, 2)
      : '';

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="console-logs-scope space-y-2.5 sm:space-y-3">
      <Card className="gap-3 p-4 sm:p-5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h1
              className="shrink-0 text-base font-semibold leading-tight"
              style={{ color: 'var(--ds-text-primary)' }}
            >
              全部日志
            </h1>
            <StatusPill tone="neutral" className="tabular-nums">
              {total} 条
            </StatusPill>
            <span
              className="hidden truncate text-xs sm:inline"
              style={{ color: 'var(--ds-text-muted)' }}
            >
              后台运行日志与错误信息
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <label
              className="flex cursor-pointer items-center gap-1.5 text-xs"
              style={{ color: 'var(--ds-text-subtle)' }}
              title="自动刷新 (5s)"
            >
              <Switch
                checked={autoRefresh}
                onCheckedChange={setAutoRefresh}
                aria-label="自动刷新日志"
              />
              <span className="whitespace-nowrap sm:hidden">自动(5s)</span>
              <span className="hidden whitespace-nowrap sm:inline">自动刷新 (5s)</span>
            </label>

            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 px-2"
              onClick={() => loadLogs(false)}
              aria-label="刷新日志"
            >
              <RefreshCw
                className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
                strokeWidth={1.7}
              />
              <span className="hidden sm:inline">刷新</span>
            </Button>
          </div>
        </div>

        <div className="console-logs-filter-row space-y-1.5 sm:space-y-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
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
                style={{ color: 'var(--ds-icon-muted)' }}
              />
              <Input
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜索消息或来源…"
                aria-label="搜索日志消息或来源"
                className="h-8 pl-8 pr-8 text-xs sm:text-sm"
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

            <div className="console-logs-toolbar-select w-[118px] shrink-0 sm:w-[168px]">
              <SearchableSelect
                options={accountOptions}
                value={accountId}
                onValueChange={(val: string) => {
                  setAccountId(val);
                  setPage(0);
                }}
                placeholder="全部主号"
              />
            </div>
          </div>

          <div className="console-logs-levels flex flex-wrap items-center">
            <JellyRadio
              compact
              ariaLabel="按日志级别筛选"
              value={level}
              onChange={(val: string | number) => {
                setLevel(String(val));
                setPage(0);
              }}
              items={LEVEL_OPTIONS.map((opt) => ({ ...opt, ariaControls: LOGS_TABLE_ID }))}
            />
          </div>
        </div>
      </Card>

      <div id={LOGS_TABLE_ID}>
        <Card className="console-logs-table gap-0 overflow-hidden py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="logs-col-time h-9 pl-4 whitespace-nowrap">时间</TableHead>
                <TableHead className="logs-col-level h-9 whitespace-nowrap">级别</TableHead>
                <TableHead className="logs-col-source h-9 whitespace-nowrap">来源</TableHead>
                <TableHead className="logs-col-target h-9 whitespace-nowrap">主号 / 邮箱</TableHead>
                <TableHead className="logs-col-msg h-9">消息</TableHead>
                <TableHead className="logs-col-reqid h-9 whitespace-nowrap">请求编号</TableHead>
                <TableHead className="logs-col-action h-9 pr-4 text-right whitespace-nowrap">
                  操作
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && items.length === 0 ? (
                Array.from({ length: 8 }).map((_, i) => (
                  <TableRow key={i} className="logs-row-state">
                    <TableCell colSpan={7} className="py-3">
                      <Skeleton className="h-4 w-full" />
                    </TableCell>
                  </TableRow>
                ))
              ) : items.length === 0 ? (
                <TableRow className="logs-row-state">
                  <TableCell
                    colSpan={7}
                    className="py-12 text-center text-sm"
                    style={{ color: 'var(--ds-text-muted)' }}
                  >
                    暂无日志记录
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
                    <TableRow key={`${row.id}-${idx}`}>
                      <TableCell
                        className="logs-col-time py-2.5 pl-4 text-xs tabular-nums whitespace-nowrap"
                        style={{ color: 'var(--ds-text-muted)' }}
                      >
                        {formatShortTime(row.created_at)}
                      </TableCell>
                      <TableCell className="logs-col-level py-2.5 whitespace-nowrap">
                        <StatusPill tone={info.tone} bordered>
                          {info.label}
                        </StatusPill>
                      </TableCell>
                      <TableCell
                        className="logs-col-source truncate py-2.5 text-xs whitespace-nowrap"
                        style={{ color: 'var(--ds-text-subtle)' }}
                        title={row.source || undefined}
                      >
                        {row.source || '—'}
                      </TableCell>
                      <TableCell
                        className="logs-col-target truncate py-2.5 text-xs whitespace-nowrap"
                        style={{
                          color: targetLabel ? 'var(--ds-text-subtle)' : 'var(--ds-text-muted)',
                          fontFamily: row.address ? 'var(--ds-font-mono)' : undefined,
                        }}
                        title={targetLabel || undefined}
                      >
                        {targetLabel || '—'}
                      </TableCell>
                      <TableCell className="logs-col-msg py-2.5 whitespace-normal">
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="block h-auto w-full min-w-0 max-w-full justify-start whitespace-normal p-0 text-left text-[length:var(--ds-font-menu)] font-normal leading-snug"
                          style={{
                            fontFamily: 'var(--ds-font-prose)',
                            color: 'var(--ds-text-primary)',
                          }}
                          onClick={() => setDetailTarget(row)}
                        >
                          <span className="line-clamp-2 break-words" style={{ overflowWrap: 'anywhere' }}>
                            {row.message || '—'}
                          </span>
                        </Button>
                        {attrSummary ? (
                          <span
                            className="mt-0.5 block truncate text-[length:var(--ds-font-xs)]"
                            style={{ color: 'var(--ds-text-muted)', fontFamily: 'var(--ds-font-mono)' }}
                            title={attrSummary}
                          >
                            {attrSummary}
                          </span>
                        ) : null}
                        {row.source ? (
                          <span className="logs-source-inline" title={row.source}>
                            {row.source}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="logs-col-reqid py-2.5 text-xs whitespace-nowrap">
                        {row.request_id ? (
                          <Button
                            type="button"
                            variant="link"
                            size="xs"
                            className="inline-flex h-auto max-w-full min-w-0 items-center justify-start gap-1 p-0 text-left text-[length:var(--ds-font-xs)] font-normal"
                            style={{ fontFamily: 'var(--ds-font-mono)' }}
                            title={`${row.request_id} · 点击复制`}
                            onClick={() =>
                              copyWithFeedback(row.request_id || '', '已复制请求编号')
                            }
                          >
                            <span className="min-w-0 truncate">{row.request_id}</span>
                            <Copy className="size-3 shrink-0 opacity-70" strokeWidth={1.7} />
                          </Button>
                        ) : (
                          <span style={{ color: 'var(--ds-text-muted)' }}>—</span>
                        )}
                      </TableCell>
                      <TableCell className="logs-col-action py-2.5 pr-4 text-right whitespace-nowrap">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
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

          <CardFooter
            className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2.5 text-xs sm:px-4 [.border-t]:pt-2.5"
            style={{ borderColor: 'var(--ds-border-default)', color: 'var(--ds-text-muted)' }}
          >
            <span className="tabular-nums">
              共 {total} 条 · 第 {page + 1} 页
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                上一页
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!hasMore}
                onClick={() => setPage((p) => p + 1)}
              >
                下一页
              </Button>
            </div>
          </CardFooter>
        </Card>
      </div>

      <Dialog open={Boolean(detailTarget)} onOpenChange={(open) => !open && setDetailTarget(null)}>
        <DialogContent className="max-h-[88dvh] gap-3 overflow-y-auto p-4 sm:max-w-[620px] sm:p-5">
          <DialogHeader className="gap-1 pr-7 text-left">
            <DialogTitle className="text-base leading-snug">日志详情</DialogTitle>
            <DialogDescription className="text-xs leading-relaxed">
              完整的日志元数据与结构化属性。
            </DialogDescription>
          </DialogHeader>
          {detailTarget ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                {detailMeta.map((meta) => (
                  <div
                    key={meta.label}
                    className="flex items-start justify-between gap-2 rounded-[var(--ds-radius-control)] border px-3 py-2"
                    style={{
                      borderColor: 'var(--ds-border-default)',
                      backgroundColor: 'var(--ds-surface-soft)',
                    }}
                  >
                    <span className="shrink-0" style={{ color: 'var(--ds-text-muted)' }}>
                      {meta.label}
                    </span>
                    <span
                      className="min-w-0 break-all text-right"
                      style={meta.mono ? { fontFamily: 'var(--ds-font-mono)' } : undefined}
                    >
                      {meta.value}
                    </span>
                  </div>
                ))}
              </div>

              <div>
                <p
                  className="mb-1 text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  消息
                </p>
                <p
                  className="whitespace-pre-wrap break-words rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs leading-relaxed"
                  style={{
                    borderColor: 'var(--ds-border-default)',
                    backgroundColor: 'var(--ds-surface-soft)',
                    fontFamily: 'var(--ds-font-prose)',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {detailTarget.message || '—'}
                </p>
              </div>

              <div>
                <p
                  className="mb-1 text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  JSON 属性
                </p>
                <pre
                  className="max-h-[240px] overflow-auto rounded-[var(--ds-radius-control)] border px-3 py-2 text-[length:var(--ds-font-xs)] leading-relaxed whitespace-pre-wrap break-all"
                  style={{
                    borderColor: 'var(--ds-border-default)',
                    backgroundColor: 'var(--ds-surface-soft)',
                    fontFamily: 'var(--ds-font-mono)',
                  }}
                >
                  {attributesJson || '—'}
                </pre>
              </div>

              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    detailTarget &&
                    copyWithFeedback(JSON.stringify(detailTarget, null, 2), '已复制日志')
                  }
                >
                  复制日志
                </Button>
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
