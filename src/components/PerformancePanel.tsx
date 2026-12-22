import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  AlertCircle,
  ChevronDown,
  Clock,
  Cpu,
  Database,
  Gauge,
  HardDrive,
  Radio,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { MetricListRow, SectionCardHeading } from '@/design-system/patterns';
import { StatusPill } from './MailBadges';
import { formatShortTime } from '../lib/format';
import {
  fetchPerformance,
  type PerfMetricStats,
  type PerfSnapshot,
  type PerfWindowSeconds,
} from '../lib/perf';
import type { PerformanceChartMetric, PerformanceRatioItem } from './PerformanceCharts';

const PerformanceCharts = lazy(() => import('./PerformanceCharts'));

interface WindowOption {
  value: PerfWindowSeconds;
  label: string;
}

const WINDOW_OPTIONS: readonly WindowOption[] = [
  { value: 300, label: '5分钟' },
  { value: 3600, label: '1小时' },
  { value: 86400, label: '24小时' },
];

const METRIC_LABELS: Record<string, string> = {
  // Client telemetry metrics (perf.py: CLIENT_METRIC_NAMES -> client.<name>)
  'client.list_ms': '前端列表渲染',
  'client.detail_ms': '前端详情打开',
  'client.cached_ms': '前端缓存命中',
  'client.sse_transit_ms': '精确流跨机传输（估算）',
  'client.sse_render_ms': '精确流验证码渲染',
  'client.sse_clock_rtt_ms': '精确流校时往返',
  list_ms: '前端列表渲染',
  detail_ms: '前端详情打开',
  cached_ms: '前端缓存命中',
  sse_transit_ms: '精确流跨机传输（估算）',
  sse_render_ms: '精确流验证码渲染',
  sse_clock_rtt_ms: '精确流校时往返',

  // Server SSE / event pipeline metrics
  'server.event_prepare_ms': '事件组装耗时',
  'server.otp_ms': '验证码提取耗时',
  'server.sse_auth_ms': '精确流鉴权耗时',
  'server.sse_queue_ms': '精确流排队耗时',
  'server.sse_send_ms': '精确流发送耗时',
  'server.event_pipeline_ms': '事件消费至待发耗时',
  event_prepare_ms: '事件组装耗时',
  otp_ms: '验证码提取耗时',
  sse_auth_ms: '精确流鉴权耗时',
  sse_queue_ms: '精确流排队耗时',
  sse_send_ms: '精确流发送耗时',
  event_pipeline_ms: '事件消费至待发耗时',

  // Server route metrics (perf.py: _classify_http_route)
  'server.messages_list': '邮件列表接口',
  'server.messages_clear': '清空邮件接口',
  'server.messages_other': '邮件列表其他请求',
  'server.message_detail': '邮件详情接口',
  'server.message_delete': '删除邮件接口',
  'server.message_other': '单封邮件其他请求',
  'server.message_html': '邮件正文接口',
  'server.message_read': '标记已读接口',
  'server.unread': '未读统计接口',
  'server.mark_all_read': '全部已读接口',
  'server.domains_list': '域名列表接口',
  'server.domains_create': '新增域名接口',
  'server.domains_check_mx': '域名 MX 检测',
  'server.view_link': '短链查询接口',
  'server.short_links_batch': '批量短链接口',
  'server.vault_list': '收藏列表接口',
  'server.vault_create': '加入收藏接口',
  'server.vault_batch_delete': '批量移除收藏',
  'server.vault_update': '更新收藏备注',
  'server.vault_delete': '移除收藏接口',
  'server.vault_other': '收藏其他请求',
  'server.vault_purge': '彻底清理收藏',
  'server.admin_other': '后台其他接口',
  'server.aliases_list': '别名列表接口',
  'server.aliases_mutate': '别名变更接口',
  'server.aliases_action': '别名凭证轮换',
  'server.accounts_get': '主号详情接口',
  'server.accounts_mutate': '主号变更接口',
  'server.public_view_page': '公开查信页',
  'server.public_messages_list': '公开邮件列表',
  'server.public_message_detail': '公开邮件详情',
  'server.public_message_html': '公开邮件正文',
  'server.public_entry': '公开入口页',
  'server.public_short_page': '短链查信页',
  'server.public_short_otp': '短链验证码接口',
  'server.healthz': '健康检查',
  'server.other': '其他服务请求',

  // Unprefixed / handler-level metrics
  list_messages: '邮件列表查询',
  messages_list: '邮件列表查询',
  messages_clear: '清空邮件',
  clear_messages: '清空邮件',
  message_detail: '邮件详情查询',
  message_preview: '邮件预览查询',
  message_html: '邮件正文渲染',
  message_read: '标记单封已读',
  message_delete: '删除单封邮件',
  delete_message: '删除单封邮件',
  mark_read: '标记单封已读',
  mark_all_read: '全部标为已读',
  unread: '未读统计',
  unread_summary: '未读统计',
  preview_ms: '邮件预览',
  html_ms: 'HTML 正文',
  read_ms: '标记已读',
  unread_ms: '未读统计',
  sync_ms: '邮箱同步',
  imap_sync: 'IMAP 同步',
  idle_sync: 'IDLE 同步',
  db_query: '数据库查询',
  domains_list: '域名列表',
  domains_create: '新增域名',
  domains_check_mx: '域名 MX 检测',
  view_link: '短链查询',
  short_links_batch: '批量短链',
  vault_list: '收藏列表',
  vault_create: '加入收藏',
  vault_batch_delete: '批量移除收藏',
  vault_update: '更新收藏备注',
  vault_delete: '移除收藏',
  vault_purge: '彻底清理收藏',
  aliases_list: '别名列表',
  aliases_mutate: '别名变更',
  aliases_action: '别名凭证轮换',
  accounts_get: '主号详情',
  accounts_mutate: '主号变更',
  public_view_page: '公开查信页',
  public_messages_list: '公开邮件列表',
  public_message_detail: '公开邮件详情',
  public_message_html: '公开邮件正文',
  public_entry: '公开入口页',
  public_short_page: '短链查信页',
  public_short_otp: '短链验证码',
  healthz: '健康检查',
};

const METRIC_NOTES: Record<string, string> = {
  'client.sse_transit_ms': '跨机估算，含时钟误差；按连接前后校时修正',
  sse_transit_ms: '跨机估算，含时钟误差；按连接前后校时修正',
  'client.sse_render_ms': '浏览器收到新信至验证码按钮实际渲染可用',
  sse_render_ms: '浏览器收到新信至验证码按钮实际渲染可用',
  'client.sse_clock_rtt_ms': '精确流连接前后校时请求最小往返耗时',
  sse_clock_rtt_ms: '精确流连接前后校时请求最小往返耗时',
  'server.event_prepare_ms': '服务端组装精确流新信载荷耗时',
  event_prepare_ms: '服务端组装精确流新信载荷耗时',
  'server.otp_ms': '服务端提取邮件验证码耗时',
  otp_ms: '服务端提取邮件验证码耗时',
  'server.sse_auth_ms': '服务端精确流鉴权耗时',
  sse_auth_ms: '服务端精确流鉴权耗时',
  'server.sse_queue_ms': '服务端事件在精确流发送队列等待耗时',
  sse_queue_ms: '服务端事件在精确流发送队列等待耗时',
  'server.sse_send_ms': '服务端发送精确流事件耗时',
  sse_send_ms: '服务端发送精确流事件耗时',
  'server.event_pipeline_ms': '服务端从消费事件到准备发送耗时',
  event_pipeline_ms: '服务端从消费事件到准备发送耗时',
};

const METRIC_PREFIX_LABELS: Record<string, string> = {
  client: '前端',
  server: '服务端',
  api: '接口',
  mail: '邮件',
  db: '数据库',
  imap: 'IMAP',
};

const RESOURCE_LABELS: Record<string, string> = {
  // Process & runtime (perf.py: collect_resources)
  uptime_s: '运行时长',
  uptime_seconds: '运行时长',
  uptime_sec: '运行时长',
  uptime: '运行时长',
  process_cpu_s: '进程 CPU 耗时',
  cpu_percent: 'CPU 占用',
  cpu_pct: 'CPU 占用',
  rss_mb: '进程内存',
  rss_bytes: '进程内存',
  memory_bytes: '进程内存',
  memory_mb: '进程内存',
  mem_bytes: '进程内存',
  mem_mb: '进程内存',
  heap_bytes: '堆内存',
  heap_mb: '堆内存',
  heap_alloc_bytes: '堆分配内存',
  threads: '活跃线程',
  thread_count: '活跃线程',
  open_fds: '文件描述符',
  fds: '文件描述符',
  asyncio_tasks: '异步任务',
  goroutines: '协程数',

  // Disk & storage
  disk_free_bytes: '磁盘可用空间',
  disk_used_bytes: '磁盘已用空间',
  disk_total_bytes: '磁盘总空间',
  db_size_bytes: '数据库体积',
  db_bytes: '数据库体积',
  db_mb: '数据库体积',
  sqlite_size_bytes: 'SQLite 体积',
  wal_size_bytes: 'WAL 日志体积',
  wal_bytes: 'WAL 日志体积',

  // SSE & mail events
  sse_clients: 'SSE 连接',
  sse_connections: 'SSE 连接',
  active_sse: 'SSE 连接',
  sse_dropped_events: 'SSE 丢弃事件',
  live_sse_clients: '实时 SSE 连接',
  live_sse_dropped: '实时 SSE 丢弃',
  mail_events_enabled: '邮件事件流',
  pending_events: '待处理事件',

  // IMAP IDLE (perf.py: _IDLE_NUMERIC_FIELDS)
  idle_connected: 'IDLE 连接状态',
  idle_connected_mailboxes: 'IDLE 已连邮箱',
  idle_total_mailboxes: 'IDLE 监听总数',
  idle_push_count: 'IDLE 推送次数',
  idle_sync_failures: 'IDLE 同步失败',
  idle_retrying_accounts: 'IDLE 重试主号',
  idle_last_sync_ms: 'IDLE 最近同步',
  idle_coalesced_events: 'IDLE 合并事件',
  idle_sync_batches: 'IDLE 同步批次',
  idle_sync_calls: 'IDLE 同步调用',
  idle_connections: 'IMAP IDLE 连接',
  imap_connections: 'IMAP 连接',
  idle_workers: 'IDLE 工作协程',

  // PostgreSQL pool (perf.py: _PG_POOL_NUMERIC_FIELDS)
  pg_pool_size: '数据库连接池',
  pg_pool_available: '可用数据库连接',
  pg_requests_waiting: '等待连接请求',
  db_connections: '数据库连接',

  // Cache & queue
  cache_entries: '缓存条目',
  cache_items: '缓存条目',
  cache_hit_ratio: '缓存命中率',
  cache_hit_rate: '缓存命中率',
  queue_size: '队列积压',
  pending_tasks: '待处理任务',
};

type BooleanStatusKind = 'enabled' | 'connected' | 'active' | 'ready' | 'healthy';

function getBooleanStatusKind(key: string): BooleanStatusKind | null {
  const k = key.trim().toLowerCase();
  if (/(?:^|_)enabled$/.test(k)) return 'enabled';
  if (/(?:^|_)connected$/.test(k)) return 'connected';
  if (/(?:^|_)active$/.test(k)) return 'active';
  if (/(?:^|_)ready$/.test(k)) return 'ready';
  if (/(?:^|_)(healthy|ok)$/.test(k)) return 'healthy';
  return null;
}

function formatBooleanStatus(kind: BooleanStatusKind, value: number): string {
  const on = value > 0;
  switch (kind) {
    case 'enabled':
      return on ? '已启用' : '未启用';
    case 'connected':
      return on ? '已连接' : '未连接';
    case 'active':
      return on ? '运行中' : '未激活';
    case 'ready':
      return on ? '已就绪' : '未就绪';
    case 'healthy':
      return on ? '正常' : '异常';
  }
}

function parseWindowSeconds(raw: string): PerfWindowSeconds {
  if (raw === '3600') return 3600;
  if (raw === '86400') return 86400;
  return 300;
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return value.toLocaleString('en-US');
  const abs = Math.abs(value);
  if (abs >= 100) return Math.round(value).toLocaleString('en-US');
  if (abs >= 10) return Number(value.toFixed(1)).toString();
  return Number(value.toFixed(2)).toString();
}

function formatLatencyMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms === 0) return '0 ms';
  if (ms < 10) return `${Number(ms.toFixed(1))} ms`;
  return `${Math.round(ms).toLocaleString('en-US')} ms`;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  if (gb < 1024) return `${gb.toFixed(2)} GB`;
  return `${(gb / 1024).toFixed(2)} TB`;
}

function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${formatCompactNumber(seconds)} s`;
  const totalSec = Math.floor(seconds);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const remSec = totalSec % 60;
  if (days > 0) return hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
  if (hours > 0) return minutes > 0 ? `${hours}小时 ${minutes}分` : `${hours}小时`;
  return remSec > 0 ? `${minutes}分 ${remSec}秒` : `${minutes}分`;
}

function formatResourceValue(key: string, value: number): string {
  if (!Number.isFinite(value)) return '—';
  const k = key.trim().toLowerCase();

  const statusKind = getBooleanStatusKind(k);
  if (statusKind && (value === 0 || value === 1)) {
    return formatBooleanStatus(statusKind, value);
  }
  if (/(?:^|_)(bytes?|octets)$/.test(k) || k.includes('_bytes_')) {
    return formatByteSize(value);
  }
  if (/(?:^|_)(kb|kib)$/.test(k)) {
    return formatByteSize(value * 1024);
  }
  if (/(?:^|_)(mb|mib)$/.test(k)) {
    return value >= 1024
      ? `${(value / 1024).toFixed(2)} GB`
      : `${formatCompactNumber(value)} MB`;
  }
  if (/(?:^|_)(gb|gib)$/.test(k)) {
    return `${formatCompactNumber(value)} GB`;
  }
  if (/(?:^|_)(pct|percent|percentage)$/.test(k) || k.includes('percent')) {
    return `${formatCompactNumber(value)}%`;
  }
  if (/(?:^|_)(ratio|rate)$/.test(k) && !k.includes('per_sec') && value >= 0 && value <= 1) {
    return `${formatCompactNumber(value * 100)}%`;
  }
  if (/(?:^|_)ms$/.test(k) || k.includes('_ms_')) {
    return formatLatencyMs(value);
  }
  if (k.includes('uptime')) {
    return formatDurationSeconds(value);
  }
  if (/(?:^|_)(sec|secs|seconds|s)$/.test(k) && !k.includes('per_s')) {
    return `${formatCompactNumber(value)} s`;
  }
  if (/(?:^|_)(per_sec|per_s|qps|rps)$/.test(k)) {
    return `${formatCompactNumber(value)} /s`;
  }

  return formatCompactNumber(value);
}

function getResourceMeta(
  key: string,
  value: number
): {
  label: string;
  tone: 'coral' | 'teal' | 'blue' | 'gold' | 'neutral';
  icon: ReactNode;
} {
  const k = key.trim().toLowerCase();
  const label = RESOURCE_LABELS[k] || key;
  const statusKind = getBooleanStatusKind(k);

  if (statusKind && (value === 0 || value === 1)) {
    return {
      label,
      tone: value > 0 ? 'teal' : 'coral',
      icon: <Radio className="size-4" strokeWidth={1.7} />,
    };
  }
  if (k.includes('pg_') || k.includes('db') || k.includes('sqlite') || k.includes('wal')) {
    return {
      label,
      tone: 'blue',
      icon: <Database className="size-4" strokeWidth={1.7} />,
    };
  }
  if (k.includes('cpu')) {
    return {
      label,
      tone: 'gold',
      icon: <Cpu className="size-4" strokeWidth={1.7} />,
    };
  }
  if (
    k.includes('mem') ||
    k.includes('rss') ||
    k.includes('heap') ||
    k.includes('disk') ||
    k.includes('bytes')
  ) {
    return {
      label,
      tone: 'teal',
      icon: <HardDrive className="size-4" strokeWidth={1.7} />,
    };
  }
  if (
    k.includes('sse') ||
    k.includes('idle') ||
    k.includes('imap') ||
    k.includes('conn') ||
    k.includes('event')
  ) {
    return {
      label,
      tone: 'teal',
      icon: <Radio className="size-4" strokeWidth={1.7} />,
    };
  }
  if (
    k.includes('uptime') ||
    k.endsWith('_ms') ||
    k.endsWith('_s') ||
    k.endsWith('_sec') ||
    k.endsWith('_seconds')
  ) {
    return {
      label,
      tone: 'neutral',
      icon: <Clock className="size-4" strokeWidth={1.7} />,
    };
  }

  return {
    label,
    tone: 'neutral',
    icon: <Gauge className="size-4" strokeWidth={1.7} />,
  };
}

function getMetricLabel(key: string): string {
  const trimmed = key.trim();
  if (METRIC_LABELS[trimmed]) return METRIC_LABELS[trimmed];
  const lower = trimmed.toLowerCase();
  if (METRIC_LABELS[lower]) return METRIC_LABELS[lower];
  const dotIdx = lower.indexOf('.');
  if (dotIdx > 0) {
    const prefix = lower.slice(0, dotIdx);
    const suffix = lower.slice(dotIdx + 1);
    const suffixLabel = METRIC_LABELS[suffix];
    const prefixLabel = METRIC_PREFIX_LABELS[prefix];
    if (suffixLabel && prefixLabel) return `${prefixLabel} · ${suffixLabel}`;
    if (suffixLabel) return suffixLabel;
  }
  return key;
}

function getMetricNote(key: string): string | null {
  const trimmed = key.trim();
  if (METRIC_NOTES[trimmed]) return METRIC_NOTES[trimmed];
  const lower = trimmed.toLowerCase();
  if (METRIC_NOTES[lower]) return METRIC_NOTES[lower];
  const dotIdx = lower.indexOf('.');
  if (dotIdx > 0) {
    const suffix = lower.slice(dotIdx + 1);
    if (METRIC_NOTES[suffix]) return METRIC_NOTES[suffix];
  }
  return null;
}

function isCrossMachineMetric(key: string): boolean {
  const lower = key.trim().toLowerCase();
  return lower === 'client.sse_transit_ms' || lower === 'sse_transit_ms';
}

const PRIORITY_METRIC_KEYS = [
  'client.sse_render_ms',
  'client.detail_ms',
  'client.list_ms',
  'server.messages_list',
  'server.message_detail',
  'server.event_pipeline_ms',
] as const;

export function PerformancePanel() {
  const [windowSec, setWindowSec] = useState<PerfWindowSeconds>(300);
  const [snapshot, setSnapshot] = useState<PerfSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [resourcesOpen, setResourcesOpen] = useState(false);

  const requestRef = useRef<AbortController | null>(null);
  const deferredWindowRef = useRef<PerfWindowSeconds | null>(null);

  const loadSnapshot = useCallback(async (targetWindow: PerfWindowSeconds, force = false) => {
    if (!force && typeof document !== 'undefined' && document.hidden) {
      deferredWindowRef.current = targetWindow;
      setLoading(false);
      return;
    }

    deferredWindowRef.current = null;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;

    setLoading(true);
    setError('');

    const result = await fetchPerformance(targetWindow, controller.signal);
    if (controller.signal.aborted || result.status === 'aborted') return;

    requestRef.current = null;
    setLoading(false);

    if (result.status === 'unsupported') {
      setUnsupported(true);
      setSnapshot(null);
      setError('');
      return;
    }

    if (result.status === 'error') {
      setUnsupported(false);
      setError(result.message);
      return;
    }

    setUnsupported(false);
    setSnapshot(result.data);
    setUpdatedAt(new Date().toISOString());
  }, []);

  useEffect(() => {
    void loadSnapshot(windowSec);
    return () => {
      requestRef.current?.abort();
    };
  }, [windowSec, loadSnapshot]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) return;
      const pending = deferredWindowRef.current;
      if (pending !== null) {
        deferredWindowRef.current = null;
        void loadSnapshot(pending);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [loadSnapshot]);

  const metricEntries = useMemo<Array<[string, PerfMetricStats]>>(() => {
    if (!snapshot) return [];
    return Object.entries(snapshot.metrics);
  }, [snapshot]);

  const resourceEntries = useMemo<Array<[string, number]>>(() => {
    if (!snapshot) return [];
    return Object.entries(snapshot.resources);
  }, [snapshot]);

  const totalSamples = useMemo(
    () => metricEntries.reduce((sum, [, stats]) => sum + stats.count, 0),
    [metricEntries]
  );

  const clientCacheHit = useMemo(() => {
    if (!snapshot) return null;
    const cachedCount = Math.max(0, snapshot.metrics['client.cached_ms']?.count ?? 0);
    const detailCount = Math.max(0, snapshot.metrics['client.detail_ms']?.count ?? 0);
    const total = cachedCount + detailCount;
    if (total <= 0) return null;
    const ratioPct = (cachedCount / total) * 100;
    return {
      cachedCount,
      total,
      ratioPct,
    };
  }, [snapshot]);

  const hasMetricSamples = metricEntries.length > 0 && totalSamples > 0;
  const chartMetrics = useMemo<PerformanceChartMetric[]>(
    () =>
      metricEntries
        .filter(([, stats]) => stats.count > 0)
        .map(([key, stats]) => ({
          key,
          label: getMetricLabel(key),
          stats,
        })),
    [metricEntries]
  );

  const ratioItems = useMemo<PerformanceRatioItem[]>(() => {
    if (!snapshot) return [];
    const list: PerformanceRatioItem[] = [];
    if (clientCacheHit) {
      list.push({
        id: 'client-cache',
        label: '前端缓存命中率',
        detail: `${clientCacheHit.cachedCount} / ${clientCacheHit.total} 次`,
        percent: clientCacheHit.ratioPct,
        tone: 'teal',
      });
    }
    const idleConn = snapshot.resources.idle_connected_mailboxes;
    const idleTotal = snapshot.resources.idle_total_mailboxes;
    if (
      typeof idleConn === 'number' &&
      typeof idleTotal === 'number' &&
      Number.isFinite(idleConn) &&
      Number.isFinite(idleTotal) &&
      idleTotal > 0
    ) {
      list.push({
        id: 'idle-ratio',
        label: 'IDLE 邮箱连接率',
        detail: `${Math.round(idleConn)} / ${Math.round(idleTotal)} 邮箱`,
        percent: (idleConn / idleTotal) * 100,
        tone: 'blue',
      });
    }
    const pgAvail = snapshot.resources.pg_pool_available;
    const pgSize = snapshot.resources.pg_pool_size;
    if (
      typeof pgAvail === 'number' &&
      typeof pgSize === 'number' &&
      Number.isFinite(pgAvail) &&
      Number.isFinite(pgSize) &&
      pgSize > 0
    ) {
      list.push({
        id: 'pg-avail',
        label: '数据库连接可用率',
        detail: `${Math.round(pgAvail)} / ${Math.round(pgSize)} 连接`,
        percent: (pgAvail / pgSize) * 100,
        tone: 'gold',
      });
    }
    return list;
  }, [snapshot, clientCacheHit]);

  const hasCrossMachineMetric = useMemo(
    () => metricEntries.some(([key]) => isCrossMachineMetric(key)),
    [metricEntries]
  );
  const keyHighlights = useMemo<Array<[string, PerfMetricStats]>>(() => {
    const withSamples = metricEntries.filter(([, stats]) => stats.count > 0);
    const chosen: Array<[string, PerfMetricStats]> = [];
    const seen = new Set<string>();
    for (const targetKey of PRIORITY_METRIC_KEYS) {
      const found = withSamples.find(([key]) => key === targetKey);
      if (found && !seen.has(found[0])) {
        chosen.push(found);
        seen.add(found[0]);
      }
      if (chosen.length >= 4) break;
    }
    if (chosen.length < 4) {
      for (const entry of withSamples) {
        if (!seen.has(entry[0])) {
          chosen.push(entry);
          seen.add(entry[0]);
        }
        if (chosen.length >= 4) break;
      }
    }
    return chosen;
  }, [metricEntries]);
  const activeWindowLabel =
    WINDOW_OPTIONS.find((opt) => opt.value === windowSec)?.label ?? '5分钟';

  return (
    <Card className="gap-3 p-3.5 sm:p-5">
      <SectionCardHeading
        className="ds-tabular-badge ds-heading-safe"
        title="性能监控"
        subtitle="读信与推送延迟、服务资源 · 分位数按窗口估算"
        badge={!unsupported && snapshot ? `${totalSamples} 样本` : undefined}
        rightSlot={
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={loading}
            onClick={() => void loadSnapshot(windowSec, true)}
          >
            <RefreshCw
              className={`size-3 ${loading ? 'animate-spin' : ''}`}
              strokeWidth={1.7}
            />
            刷新
          </Button>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={String(windowSec)}
          onValueChange={(val) => setWindowSec(parseWindowSeconds(val))}
          className="w-full sm:w-auto"
        >
          <TabsList className="h-8 w-full sm:w-fit" aria-label="性能统计时间窗口">
            {WINDOW_OPTIONS.map((opt) => (
              <TabsTrigger
                key={opt.value}
                value={String(opt.value)}
                className="px-3 text-xs tabular-nums"
              >
                {opt.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        {!unsupported && updatedAt ? (
          <span
            className="text-xs tabular-nums"
            style={{ color: 'var(--ds-text-muted)' }}
          >
            窗口 {activeWindowLabel} · 更新于 {formatShortTime(updatedAt)}
          </span>
        ) : null}
      </div>

      {loading && !snapshot && !unsupported ? (
        <div className="flex flex-col gap-2 py-1">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : unsupported ? (
        <div
          className="flex flex-col items-center justify-center gap-1.5 rounded-[var(--ds-radius-inner)] border px-4 py-6 text-center"
          style={{
            backgroundColor: 'var(--ds-surface-soft)',
            borderColor: 'var(--ds-border-default)',
          }}
        >
          <Activity
            className="size-5"
            strokeWidth={1.7}
            style={{ color: 'var(--ds-icon-muted)' }}
          />
          <p className="text-sm font-medium" style={{ color: 'var(--ds-text-primary)' }}>
            当前服务端暂不支持性能监控接口
          </p>
          <p className="text-xs" style={{ color: 'var(--ds-text-muted)' }}>
            已自动兼容回退，不影响正常收发与管理功能。
          </p>
        </div>
      ) : error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ds-radius-inner)] border px-3.5 py-2.5"
          style={{
            backgroundColor: 'var(--ds-status-danger-soft)',
            borderColor: 'var(--ds-status-danger-border)',
            color: 'var(--ds-status-danger-text)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2 text-xs font-medium">
            <AlertCircle className="size-4 shrink-0" strokeWidth={1.7} />
            <span className="break-words">{error}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => void loadSnapshot(windowSec, true)}
          >
            重试
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {keyHighlights.length > 0 ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {keyHighlights.map(([name, stats]) => (
                <div
                  key={name}
                  className="min-w-0 rounded-[var(--ds-radius-inner)] border px-3 py-2"
                  style={{
                    backgroundColor: 'var(--ds-surface-soft)',
                    borderColor: 'var(--ds-border-default)',
                  }}
                >
                  <p
                    className="truncate text-[length:var(--ds-font-xs)] leading-snug"
                    style={{ color: 'var(--ds-text-muted)' }}
                    title={getMetricLabel(name)}
                  >
                    {getMetricLabel(name)}
                  </p>
                  <div className="mt-1 flex items-baseline justify-between gap-1.5">
                    <span
                      className="text-sm font-semibold tabular-nums"
                      style={{ color: 'var(--ds-text-primary)' }}
                    >
                      P95 {formatLatencyMs(stats.p95)}
                    </span>
                    <span
                      className="shrink-0 text-[length:var(--ds-font-xs)] tabular-nums"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {stats.count}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {chartMetrics.length > 0 || ratioItems.length > 0 ? (
            <Suspense
              fallback={
                <div className="console-perf-charts-grid">
                  <Skeleton className="h-[280px] w-full rounded-[var(--ds-radius-card)]" />
                  <Skeleton className="h-[280px] w-full rounded-[var(--ds-radius-card)]" />
                </div>
              }
            >
              <PerformanceCharts
                metrics={chartMetrics}
                ratios={ratioItems}
                totalSamples={totalSamples}
                activeWindowLabel={activeWindowLabel}
              />
            </Suspense>
          ) : null}

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h4
                  className="text-xs font-semibold"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  延迟分位数
                </h4>
                {clientCacheHit ? (
                  <StatusPill
                    tone={clientCacheHit.ratioPct >= 50 ? 'success' : 'neutral'}
                    bordered
                    className="tabular-nums"
                  >
                    缓存命中 {formatCompactNumber(clientCacheHit.ratioPct)}%（
                    {clientCacheHit.cachedCount}/{clientCacheHit.total}）
                  </StatusPill>
                ) : null}
                {hasCrossMachineMetric ? (
                  <StatusPill tone="neutral" bordered>
                    跨机估算含时钟误差
                  </StatusPill>
                ) : null}
              </div>
              <span
                className="text-xs"
                style={{ color: 'var(--ds-text-muted)' }}
              >
                单位：毫秒 (ms)
              </span>
            </div>

            {!hasMetricSamples ? (
              <div
                className="rounded-[var(--ds-radius-inner)] border py-5 text-center text-xs"
                style={{
                  backgroundColor: 'var(--ds-surface-soft)',
                  borderColor: 'var(--ds-border-default)',
                  color: 'var(--ds-text-muted)',
                }}
              >
                暂无样本
              </div>
            ) : (
              <div
                className="console-perf-table overflow-hidden rounded-[var(--ds-radius-inner)] border"
                style={{ borderColor: 'var(--ds-border-default)' }}
              >
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="perf-col-name h-8 pl-3 text-xs">指标</TableHead>
                      <TableHead className="perf-col-count h-8 text-right text-xs">样本数</TableHead>
                      <TableHead className="perf-col-num h-8 text-right text-xs">P50</TableHead>
                      <TableHead className="perf-col-num h-8 text-right text-xs">P95</TableHead>
                      <TableHead className="perf-col-num h-8 pr-3 text-right text-xs">P99</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {metricEntries.map(([name, stats]) => {
                      const label = getMetricLabel(name);
                      const note = getMetricNote(name);
                      const emptyRow = stats.count <= 0;
                      return (
                        <TableRow key={name} className={emptyRow ? 'perf-row-empty' : undefined}>
                          <TableCell
                            className="perf-col-name py-2 pl-3 text-xs font-medium whitespace-normal"
                            style={{ color: 'var(--ds-text-primary)' }}
                          >
                            <div>{label}</div>
                            {note ? (
                              <p
                                className="mt-0.5 text-[length:var(--ds-font-xs)] font-normal leading-snug"
                                style={{ color: 'var(--ds-text-muted)' }}
                              >
                                {note}
                              </p>
                            ) : null}
                          </TableCell>
                          <TableCell className="perf-col-count py-2 text-right text-xs tabular-nums">
                            {stats.count.toLocaleString('en-US')}
                          </TableCell>
                          {emptyRow ? (
                            <TableCell
                              colSpan={3}
                              className="perf-col-empty py-2 pr-3 text-right text-xs"
                              style={{ color: 'var(--ds-text-muted)' }}
                            >
                              暂无样本
                            </TableCell>
                          ) : (
                            <>
                              <TableCell className="perf-col-p50 perf-col-num py-2 text-right text-xs font-medium tabular-nums">
                                <span className="perf-stat-label">P50</span>
                                <span>{formatLatencyMs(stats.p50)}</span>
                              </TableCell>
                              <TableCell className="perf-col-p95 perf-col-num py-2 text-right text-xs font-medium tabular-nums">
                                <span className="perf-stat-label">P95</span>
                                <span>{formatLatencyMs(stats.p95)}</span>
                              </TableCell>
                              <TableCell className="perf-col-p99 perf-col-num py-2 pr-3 text-right text-xs font-semibold tabular-nums">
                                <span className="perf-stat-label">P99</span>
                                <span>{formatLatencyMs(stats.p99)}</span>
                              </TableCell>
                            </>
                          )}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>

          <div
            className="rounded-[var(--ds-radius-inner)] border"
            style={{ borderColor: 'var(--ds-border-default)' }}
          >
            <Button
              type="button"
              variant="ghost"
              aria-expanded={resourcesOpen}
              aria-controls="perf-resources-panel"
              onClick={() => setResourcesOpen((prev) => !prev)}
              className="flex h-auto w-full items-center justify-between gap-2 rounded-[var(--ds-radius-inner)] px-3 py-2 text-left hover:bg-[var(--ds-surface-row-hover)]"
            >
              <span className="flex items-center gap-2">
                <span
                  className="text-xs font-semibold"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  运行资源
                </span>
                <StatusPill tone="neutral" className="tabular-nums">
                  {resourceEntries.length} 项
                </StatusPill>
              </span>
              <span
                className="inline-flex items-center gap-1 text-xs font-normal"
                style={{ color: 'var(--ds-text-muted)' }}
              >
                {resourcesOpen ? '收起' : '展开'}
                <ChevronDown
                  className={`size-3.5 transition-transform duration-150 ${resourcesOpen ? 'rotate-180' : ''}`}
                  strokeWidth={1.7}
                />
              </span>
            </Button>

            <div
              id="perf-resources-panel"
              hidden={!resourcesOpen}
              className="border-t px-2.5 py-2"
              style={{ borderColor: 'var(--ds-border-default)' }}
            >
              {resourceEntries.length === 0 ? (
                <p
                  className="py-4 text-center text-xs"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  暂无样本
                </p>
              ) : (
                <div className="console-perf-resources">
                  {resourceEntries.map(([key, value]) => {
                    const meta = getResourceMeta(key, value);
                    return (
                      <MetricListRow
                        key={key}
                        icon={meta.icon}
                        tone={meta.tone}
                        title={meta.label}
                        value={formatResourceValue(key, value)}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
