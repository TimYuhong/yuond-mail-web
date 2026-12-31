import { ListHoverPill } from './ListHoverPill';
import { ConsoleFilter } from './ConsoleFilter';
import { ConsoleRefresh } from './ConsoleRefresh';
import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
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
} from 'lucide-react';
import { BorderBeam } from '@/components/ui/border-beam';
import { Button } from '@/components/ui/button';
import { MagicCard } from '@/components/ui/magic-card';
import { Skeleton } from '@/components/ui/skeleton';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { StatusDot } from './MailBadges';
import { DeliveryTimingPanel } from './DeliveryTimingPanel';
import { BrowserPerformance } from './BrowserPerformance';
import { formatShortTime } from '../lib/format';
import { fetchPerformance } from '../lib/perfSnapshot';
import type { PerfMetricStats, PerfSnapshot, PerfWindowSeconds } from '../lib/perf';
import type { PerformanceChartMetric, PerformanceRatioItem } from './PerformanceCharts';

const PerformanceCharts = lazy(() => import('./PerformanceCharts'));

interface PerformancePanelProps {
  /** Optional counter incremented by parent topbar refresh button */
  refreshSignal?: number;
  onBusyChange?: (loading: boolean) => void;
}

interface WindowOption {
  value: PerfWindowSeconds;
  label: string;
}

type SnapshotView = { window: PerfWindowSeconds } & (
  | { status: 'ok'; data: PerfSnapshot; updatedAt: string }
  | { status: 'unsupported' }
  | { status: 'error'; message: string }
);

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
  'client.island_fetch_ms': '灵动岛摘要请求',
  'client.island_render_ms': '灵动岛渲染可见',
  'client.island_ready_ms': 'SSE 至灵动岛就绪',
  'client.mail_to_island_ms': '收件到灵动岛可用（估算）',
  list_ms: '前端列表渲染',
  detail_ms: '前端详情打开',
  cached_ms: '前端缓存命中',
  sse_transit_ms: '精确流跨机传输（估算）',
  sse_render_ms: '精确流验证码渲染',
  sse_clock_rtt_ms: '精确流校时往返',
  island_fetch_ms: '灵动岛摘要请求',
  island_render_ms: '灵动岛渲染可见',
  island_ready_ms: 'SSE 至灵动岛就绪',
  mail_to_island_ms: '收件到灵动岛可用（估算）',

  // Server delivery & event pipeline metrics
  'server.idle_wait_ms': '同步调度等待（批次）',
  'server.sync_request_ms': '同步请求响应',
  'server.archive_lag_ms': '邮件归档延迟（估算）',
  'server.event_wait_ms': '事件排队等待（估算）',
  'server.event_dispatch_ms': '事件处理与发布',
  'server.mail_to_dispatch_ms': '收件到事件发布（估算）',
  'server.archive_custom_ms': '自建域名归档延迟（估算）',
  'server.archive_icloud_ms': 'iCloud 直连归档延迟（估算）',
  'server.archive_relay_ms': 'iCloud 转发归档延迟（估算）',
  'server.archive_unknown_ms': '未归类渠道归档延迟（估算）',
  'server.event_prepare_ms': '事件组装耗时',
  'server.otp_ms': '验证码提取耗时',
  'server.sse_auth_ms': '精确流鉴权耗时',
  'server.sse_queue_ms': '精确流排队耗时',
  'server.sse_send_ms': '精确流发送耗时',
  'server.event_pipeline_ms': '事件消费至待发耗时',
  idle_wait_ms: '同步调度等待（批次）',
  sync_request_ms: '同步请求响应',
  archive_lag_ms: '邮件归档延迟（估算）',
  event_wait_ms: '事件排队等待（估算）',
  event_dispatch_ms: '事件处理与发布',
  mail_to_dispatch_ms: '收件到事件发布（估算）',
  archive_custom_ms: '自建域名归档延迟（估算）',
  archive_icloud_ms: 'iCloud 直连归档延迟（估算）',
  archive_relay_ms: 'iCloud 转发归档延迟（估算）',
  archive_unknown_ms: '未归类渠道归档延迟（估算）',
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
  'client.island_fetch_ms': '前端请求新信通知摘要的耗时',
  island_fetch_ms: '前端请求新信通知摘要的耗时',
  'client.island_render_ms': '收到新摘要至灵动岛渲染可见的耗时',
  island_render_ms: '收到新摘要至灵动岛渲染可见的耗时',
  'client.island_ready_ms': '收到 SSE 信号至首个对应可见可操作灵动岛（合并时按批次标注）',
  island_ready_ms: '收到 SSE 信号至首个对应可见可操作灵动岛（合并时按批次标注）',
  'client.mail_to_island_ms': '基于邮件内部时间与客户端单调时钟估算，不含发件方投递；摘要响应返程无法精确计算',
  mail_to_island_ms: '基于邮件内部时间与客户端单调时钟估算，不含发件方投递；摘要响应返程无法精确计算',
  'server.idle_wait_ms': '检测到入队至进入同步调度的批次级等待耗时',
  idle_wait_ms: '检测到入队至进入同步调度的批次级等待耗时',
  'server.sync_request_ms': '发起同步至收到 HTTP 响应耗时，不代表邮件已归档',
  sync_request_ms: '发起同步至收到 HTTP 响应耗时，不代表邮件已归档',
  'server.archive_lag_ms': '邮件内部时间至服务端归档入库的估算耗时',
  archive_lag_ms: '邮件内部时间至服务端归档入库的估算耗时',
  'server.event_wait_ms': '归档时间至事件处理开始的估算等待耗时',
  event_wait_ms: '归档时间至事件处理开始的估算等待耗时',
  'server.event_dispatch_ms': '服务端从事件处理开始到推送发布的耗时',
  event_dispatch_ms: '服务端从事件处理开始到推送发布的耗时',
  'server.mail_to_dispatch_ms': '同封邮件从收件时间到服务端事件发布直接计时（估算），非分位数相加，不等于浏览器收到',
  mail_to_dispatch_ms: '同封邮件从收件时间到服务端事件发布直接计时（估算），非分位数相加，不等于浏览器收到',
  'server.archive_custom_ms': '按主号配置确定的自建域名渠道归档延迟估算',
  archive_custom_ms: '按主号配置确定的自建域名渠道归档延迟估算',
  'server.archive_icloud_ms': '按主号配置确定的 iCloud 直连渠道归档延迟估算',
  archive_icloud_ms: '按主号配置确定的 iCloud 直连渠道归档延迟估算',
  'server.archive_relay_ms': '按主号配置确定的 iCloud 转发渠道归档延迟估算',
  archive_relay_ms: '按主号配置确定的 iCloud 转发渠道归档延迟估算',
  'server.archive_unknown_ms': '无法按主号配置归类的渠道归档延迟估算',
  archive_unknown_ms: '无法按主号配置归类的渠道归档延迟估算',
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
  heap_live_bytes: 'GC 后存活堆内存',
  heap_goal_bytes: 'GC 目标堆大小',
  gc_cycles: 'GC 累计次数',
  readiness_checks: '就绪检查次数',
  readiness_failures: '就绪检查失败',
  threads: '活跃线程',
  thread_count: '活跃线程',
  open_fds: '文件描述符',
  fds: '文件描述符',
  asyncio_tasks: '异步任务',
  goroutines: '协程数',

  disk_free_bytes: '磁盘可用空间',
  disk_free_mb: '磁盘可用空间',
  disk_free_pct: '磁盘可用比例',
  disk_used_bytes: '磁盘已用空间',
  disk_total_bytes: '磁盘总空间',
  db_size_bytes: '数据库体积',
  db_bytes: '数据库体积',
  db_mb: '数据库体积',
  sqlite_size_bytes: 'SQLite 体积',
  wal_size_bytes: 'WAL 日志体积',
  wal_bytes: 'WAL 日志体积',
  state_wal_bytes: '状态库 WAL 体积',

  sse_clients: 'SSE 连接',
  sse_connections: 'SSE 连接',
  active_sse: 'SSE 连接',
  sse_dropped_events: 'SSE 丢弃事件',
  live_sse_clients: '实时 SSE 连接',
  live_sse_dropped: '实时 SSE 丢弃',
  mail_events_enabled: '邮件事件流',
  pending_events: '待处理事件',
  event_backlog_probe_ok: '事件积压采集',
  oldest_pending_insert_ms: '最老待处理来信（估算 · 实时）',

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

  pg_pool_size: '数据库连接池',
  pg_pool_available: '可用数据库连接',
  pg_pool_max: '数据库连接上限',
  pg_pool_in_use: '数据库在用连接',
  pg_pool_closed_idle: '数据库连接超额关闭',
  pg_pool_closed_idle_time: '数据库连接闲置超时',
  pg_pool_closed_lifetime: '数据库连接到期关闭',
  pg_pool_wait_count: '数据库累计等待次数',
  pg_pool_wait_ms: '数据库累计等待时间',
  state_pool_size: '状态库写连接池',
  state_pool_available: '状态库空闲写连接',
  state_pool_max: '状态库写连接上限',
  state_pool_in_use: '状态库在用写连接',
  state_pool_closed_idle: '状态库写连接超额关闭',
  state_pool_closed_idle_time: '状态库写连接闲置超时',
  state_pool_closed_lifetime: '状态库写连接到期关闭',
  state_pool_wait_count: '写连接累计等待次数',
  state_pool_wait_ms: '写连接累计等待时间',
  state_read_pool_size: '状态库读连接池',
  state_read_pool_available: '状态库空闲读连接',
  state_read_pool_max: '状态库读连接上限',
  state_read_pool_in_use: '状态库在用读连接',
  state_read_pool_closed_idle: '状态库读连接超额关闭',
  state_read_pool_closed_idle_time: '状态库读连接闲置超时',
  state_read_pool_closed_lifetime: '状态库读连接到期关闭',
  state_read_pool_wait_count: '读连接累计等待次数',
  state_read_pool_wait_ms: '读连接累计等待时间',
  pg_requests_waiting: '等待连接请求',
  db_connections: '数据库连接',

  cache_entries: '缓存条目',
  cache_items: '缓存条目',
  cache_hit_ratio: '缓存命中率',
  cache_hit_rate: '缓存命中率',
  queue_size: '队列积压',
  pending_tasks: '待处理任务',
};

const RESOURCE_NOTES: Record<string, string> = {
  heap_live_bytes: '上一次 GC 标记为存活的对象大小',
  pg_pool_closed_idle: '因空闲连接达到上限而关闭的累计连接数',
  readiness_checks: '同时发起的就绪检查合并计算',
  state_wal_bytes: '文件大小包含可复用空间',
  event_backlog_probe_ok: '采集失败时，积压数量未知',
  oldest_pending_insert_ms: '实时估算值，不是分位数',
};

const QUICK_RESOURCE_KEYS = [
  'rss_mb',
  'rss_bytes',
  'memory_mb',
  'uptime_s',
  'uptime_seconds',
  'live_sse_clients',
  'sse_clients',
  'idle_push_count',
  'idle_sync_failures',
  'cpu_percent',
  'process_cpu_s',
  'asyncio_tasks',
] as const;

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
  if (k === 'oldest_pending_insert_ms') {
    if (value < 0) return '—';
    if (value < 1000) return formatLatencyMs(value);
    if (value < 59_950) return `${formatCompactNumber(value / 1000)} s`;
    return formatDurationSeconds(Math.round(value / 1000));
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
  note: string | null;
  isBoolean: boolean;
  isOk: boolean;
  icon: ReactNode;
} {
  const k = key.trim().toLowerCase();
  const label = RESOURCE_LABELS[k] || key;
  const note = RESOURCE_NOTES[k] ?? null;
  const statusKind = getBooleanStatusKind(k);
  const isBoolean = Boolean(statusKind && (value === 0 || value === 1));
  const isOk = value > 0;

  if (k.includes('pg_') || k.includes('db') || k.includes('sqlite') || k.includes('wal')) {
    return { label, note, isBoolean, isOk, icon: <Database className="size-3.5" strokeWidth={1.7} /> };
  }
  if (k.includes('cpu')) {
    return { label, note, isBoolean, isOk, icon: <Cpu className="size-3.5" strokeWidth={1.7} /> };
  }
  if (
    k.includes('mem') ||
    k.includes('rss') ||
    k.includes('heap') ||
    k.includes('disk') ||
    k.includes('bytes')
  ) {
    return { label, note, isBoolean, isOk, icon: <HardDrive className="size-3.5" strokeWidth={1.7} /> };
  }
  if (
    k.includes('sse') ||
    k.includes('idle') ||
    k.includes('imap') ||
    k.includes('conn') ||
    k.includes('event')
  ) {
    return { label, note, isBoolean, isOk, icon: <Radio className="size-3.5" strokeWidth={1.7} /> };
  }
  if (
    k.includes('uptime') ||
    k.endsWith('_ms') ||
    k.endsWith('_s') ||
    k.endsWith('_sec') ||
    k.endsWith('_seconds')
  ) {
    return { label, note, isBoolean, isOk, icon: <Clock className="size-3.5" strokeWidth={1.7} /> };
  }

  return { label, note, isBoolean, isOk, icon: <Gauge className="size-3.5" strokeWidth={1.7} /> };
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

function LatencyCard({ children }: { children: ReactNode }) {
  const reducedMotion = usePrefersReducedMotion();
  // The grid stretches the card to match the resource panel. Anchor the beam
  // to that full box, independently of MagicCard's content and hover layers.
  return (
    <div className="relative isolate min-w-0 rounded-[var(--ds-radius-card)]">
      <MagicCard
        className="op-hero-aurora h-full rounded-[inherit]"
        gradientSize={260}
        gradientColor="var(--op-recessed)"
        gradientOpacity={0.65}
        gradientFrom="var(--op-border-strong)"
        gradientTo="var(--ds-accent-teal)"
      >
        {children}
      </MagicCard>
      {!reducedMotion && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]">
          <BorderBeam
            size={120}
            duration={11}
            borderWidth={1.3}
            colorFrom="var(--ds-accent-teal)"
            colorTo="var(--ds-border-hover)"
            style={{ offsetPath: 'inset(0 round var(--ds-radius-card))' }}
          />
        </div>
      )}
    </div>
  );
}

export const PerformancePanel = memo(function PerformancePanel({ refreshSignal = 0, onBusyChange }: PerformancePanelProps) {
  const [windowSec, setWindowSec] = useState<PerfWindowSeconds>(300);
  const [view, setView] = useState<SnapshotView | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [resourcesOpen, setResourcesOpen] = useState(false);

  // The selected radio changes before the request effect runs.
  const current = view?.window === windowSec ? view : null;
  const loading = refreshing || !current;
  useEffect(() => onBusyChange?.(loading), [loading, onBusyChange]);
  const unsupported = current?.status === 'unsupported';
  const error = current?.status === 'error' ? current.message : null;
  const snapshot = current?.status === 'ok' ? current.data : null;
  const updatedAt = current?.status === 'ok' ? current.updatedAt : null;

  const requestRef = useRef<AbortController | null>(null);
  const deferredWindowRef = useRef<PerfWindowSeconds | null>(null);
  const prevSignalRef = useRef(refreshSignal);

  const loadSnapshot = useCallback(async (targetWindow: PerfWindowSeconds, force = false) => {
    requestRef.current?.abort();
    setView(prev => prev?.window === targetWindow && prev.status === 'ok' ? prev : null);
    if (!force && typeof document !== 'undefined' && document.hidden) {
      deferredWindowRef.current = targetWindow;
      setRefreshing(false);
      return;
    }

    deferredWindowRef.current = null;
    const controller = new AbortController();
    requestRef.current = controller;
    setRefreshing(true);

    const result = await fetchPerformance(targetWindow, controller.signal);
    if (controller.signal.aborted) return;

    requestRef.current = null;
    setRefreshing(false);
    if (result.status === 'aborted') {
      setView({ window: targetWindow, status: 'error', message: '采样请求已中断，请重试。' });
    } else if (result.status !== 'ok') {
      setView({ window: targetWindow, ...result });
    } else if (result.data.window !== targetWindow) {
      setView({ window: targetWindow, status: 'error', message: '返回的采样窗口与所选窗口不符，请重试。' });
    } else {
      setView({ window: targetWindow, ...result, updatedAt: new Date().toISOString() });
    }
  }, []);

  // A window change and a toolbar action in one commit need one request.
  useEffect(() => {
    const forced = refreshSignal !== prevSignalRef.current;
    prevSignalRef.current = refreshSignal;
    void loadSnapshot(windowSec, forced);
    return () => { requestRef.current?.abort(); };
  }, [refreshSignal, windowSec, loadSnapshot]);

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

  const quickResources = useMemo<Array<[string, number]>>(() => {
    if (resourceEntries.length === 0) return [];
    const byKey = new Map(resourceEntries);
    const picked: Array<[string, number]> = [];
    const seen = new Set<string>();
    for (const k of QUICK_RESOURCE_KEYS) {
      const val = byKey.get(k);
      if (val !== undefined && !seen.has(k)) {
        picked.push([k, val]);
        seen.add(k);
      }
      if (picked.length >= 6) break;
    }
    if (picked.length < 6) {
      for (const entry of resourceEntries) {
        if (!seen.has(entry[0])) {
          picked.push(entry);
          seen.add(entry[0]);
        }
        if (picked.length >= 6) break;
      }
    }
    return picked;
  }, [resourceEntries]);

  const primaryHighlight = keyHighlights[0] ?? null;
  const secondaryHighlights = keyHighlights.slice(1, 4);

  const activeWindowLabel =
    WINDOW_OPTIONS.find((opt) => opt.value === snapshot?.window)?.label ?? '';

  return (
    <div className="console-perf-scope space-y-4">
      <BrowserPerformance />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ConsoleFilter<PerfWindowSeconds> label="性能统计时间窗口" buttonClassName="tabular-nums"
          options={WINDOW_OPTIONS} value={windowSec} onChange={setWindowSec} />
        {updatedAt && (
          <span className="console-mono order-last w-full text-[11.5px] text-[var(--op-text-3)] sm:order-none sm:mr-auto sm:w-auto">
            窗口 {activeWindowLabel} · 更新于 {formatShortTime(updatedAt)}
          </span>
        )}
        <ConsoleRefresh label="刷新采样" text="刷新采样" busy={loading}
          className="console-tool-button px-2" onClick={() => void loadSnapshot(windowSec, true)} />
      </div>

      {loading && !snapshot && !unsupported ? (
        <div className="space-y-4">
          <div className="console-perf-hero-grid">
            <Skeleton className="h-[190px] w-full rounded-[12px]" />
            <Skeleton className="h-[190px] w-full rounded-[12px]" />
          </div>
          <div className="console-perf-charts-grid">
            <Skeleton className="h-[280px] w-full rounded-[12px]" />
            <Skeleton className="h-[280px] w-full rounded-[12px]" />
          </div>
        </div>
      ) : unsupported ? (
        <div className="op-card-recessed flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
          <Activity
            className="size-5"
            strokeWidth={1.7}
            style={{ color: 'var(--op-text-3)' }}
          />
          <p className="text-[13.5px] font-semibold" style={{ color: 'var(--op-text-1)' }}>
            当前服务端暂不支持性能监控接口
          </p>
          <p className="text-[12px]" style={{ color: 'var(--op-text-3)' }}>
            已自动兼容回退，不影响正常收发与管理功能。
          </p>
        </div>
      ) : error !== null ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[11px] border px-4 py-3"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--op-status-err) 6%, var(--op-sheet))',
            borderColor: 'color-mix(in srgb, var(--op-status-err) 28%, var(--op-border))',
            color: 'var(--ds-status-danger-text)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2 text-[12.5px] font-medium">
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
        <div className="space-y-4">
          {/* Delivery & Island Visual Charts (placed right after window switcher, before numeric decks) */}
          {snapshot ? (
            <DeliveryTimingPanel
              snapshot={snapshot}
              activeWindowLabel={activeWindowLabel}
            />
          ) : null}

          <div className="console-perf-hero-grid">
            <LatencyCard>
              <section
                aria-label="核心延迟指标"
                className="flex h-full flex-col justify-between gap-4 p-4 sm:p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-[var(--op-text-2)]">
                    核心延迟遥测
                  </span>
                  <span className="console-mono text-[11px] text-[var(--op-text-3)]">
                    窗口 {activeWindowLabel} · 分位数估算
                  </span>
                </div>

                {primaryHighlight ? (
                  <div className="space-y-3.5">
                    <div className="flex flex-wrap items-end justify-between gap-4">
                      <div className="min-w-0">
                        <p className="truncate text-[12px] text-[var(--op-text-2)]">
                          {getMetricLabel(primaryHighlight[0])}
                        </p>
                        {primaryHighlight[1].count === 1 ? (
                          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            <span className="text-[13px] font-semibold text-[var(--op-text-1)]">
                              仅 1 次
                            </span>
                            <span className="text-[11.5px] text-[var(--op-text-3)]">·</span>
                            <span className="console-mono text-[26px] leading-none font-semibold tracking-[-0.02em] text-[var(--op-text-1)] sm:text-[30px]">
                              {formatLatencyMs(primaryHighlight[1].p50)}
                            </span>
                          </div>
                        ) : (
                          <>
                            <div className="mt-1 flex flex-wrap items-baseline gap-x-5 gap-y-1">
                              <div className="flex items-baseline gap-1.5">
                                <span
                                  className="text-[11px] font-semibold tracking-[0.04em]"
                                  style={{ color: 'var(--op-status-ok-text)' }}
                                >
                                  P50
                                </span>
                                <span className="console-mono text-[30px] leading-none font-semibold tracking-[-0.02em] text-[var(--op-text-1)] sm:text-[34px]">
                                  {formatLatencyMs(primaryHighlight[1].p50)}
                                </span>
                              </div>
                              <div className="flex items-baseline gap-1.5">
                                <span className="text-[11px] font-medium tracking-[0.04em] text-[var(--op-text-3)]">
                                  P95
                                </span>
                                <span className="console-mono text-[22px] leading-none font-semibold text-[var(--op-text-1)] sm:text-[24px]">
                                  {formatLatencyMs(primaryHighlight[1].p95)}
                                </span>
                              </div>
                            </div>
                            <p className="console-mono mt-1.5 text-[11px] text-[var(--op-text-3)]">
                              本指标 {primaryHighlight[1].count.toLocaleString('en-US')} 样本
                            </p>
                          </>
                        )}
                      </div>

                      {primaryHighlight[1].count > 1 ? (
                        <div className="text-right">
                          <span className="block text-[11px] text-[var(--op-text-3)]">P99 尾延迟</span>
                          <span className="console-mono text-[14px] font-semibold text-[var(--op-text-1)]">
                            {formatLatencyMs(primaryHighlight[1].p99)}
                          </span>
                        </div>
                      ) : null}
                    </div>

                    {secondaryHighlights.length > 0 ? (
                      <div className="console-perf-hero-subgrid">
                        {secondaryHighlights.map(([name, stats]) => (
                          <div key={name} className="console-perf-obsidian-tile console-lift">
                            <p
                              className="truncate text-[11px] text-[var(--op-text-3)]"
                              title={getMetricLabel(name)}
                            >
                              {getMetricLabel(name)}
                            </p>
                            <div className="mt-1 flex items-baseline justify-between gap-2">
                              {stats.count === 1 ? (
                                <span className="console-mono text-[11.5px] font-semibold text-[var(--op-text-1)]">
                                  仅 1 次 · {formatLatencyMs(stats.p50)}
                                </span>
                              ) : (
                                <>
                                  <span className="console-mono text-[13px] font-semibold text-[var(--op-text-1)]">
                                    P95 {formatLatencyMs(stats.p95)}
                                  </span>
                                  <span className="console-mono shrink-0 text-[10.5px] text-[var(--op-text-3)]">
                                    P50 {formatLatencyMs(stats.p50)}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="py-5 text-[12.5px] text-[var(--op-text-3)]">
                    当前 {activeWindowLabel} 窗口内暂无延迟采样，触发读信或推送后自动汇总。
                  </div>
                )}
              </section>
            </LatencyCard>

            {/* Secondary Cabin: Recessed Runtime Resources Snapshot */}
            <section
              aria-label="运行资源概览"
              className="op-card-recessed console-lift flex min-w-0 flex-col justify-between gap-3 p-4 sm:p-5"
            >
              <div className="flex items-center justify-between gap-2">
                <h3
                  className="text-[13px] font-semibold tracking-[-0.01em]"
                  style={{ color: 'var(--op-text-1)' }}
                >
                  运行资源
                </h3>
                <span className="console-topbar-count">{resourceEntries.length} 项指标</span>
              </div>

              {quickResources.length > 0 ? (
                <div className="grid grid-cols-2 gap-2">
                  {quickResources.map(([key, value]) => {
                    const meta = getResourceMeta(key, value);
                    const formattedVal = formatResourceValue(key, value);
                    return (
                      <div
                        key={key}
                        className="min-w-0 rounded-[9px] border px-2.5 py-2"
                        style={{
                          backgroundColor: 'var(--op-sheet)',
                          borderColor: 'var(--op-border-subtle)',
                        }}
                      >
                        <span
                          className="block truncate text-[11px]"
                          style={{ color: 'var(--op-text-3)' }}
                          title={meta.label}
                        >
                          {meta.label}
                        </span>
                        <div className="mt-1">
                          {meta.isBoolean ? (
                            <StatusDot
                              tone={meta.isOk ? 'ok' : 'err'}
                              label={formattedVal}
                              className="text-[12px]"
                            />
                          ) : (
                            <span
                              className="console-mono block truncate text-[13px] font-semibold"
                              style={{ color: 'var(--op-text-1)' }}
                            >
                              {formattedVal}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="py-6 text-center text-[12px]" style={{ color: 'var(--op-text-3)' }}>
                  暂无资源遥测数据
                </p>
              )}
            </section>
          </div>

          {/* ECharts Latency & Sample Distribution + Circular Progress Ratio Cards */}
          {chartMetrics.length > 0 || ratioItems.length > 0 ? (
            <Suspense
              fallback={
                <div className="console-perf-charts-grid">
                  <Skeleton className="h-[280px] w-full rounded-[12px]" />
                  <Skeleton className="h-[280px] w-full rounded-[12px]" />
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

          {/* Latency Percentiles Detail Table */}
          <div className="op-card overflow-hidden">
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 sm:px-5"
              style={{ borderColor: 'var(--op-border-subtle)' }}
            >
              <div className="flex flex-wrap items-center gap-2">
                <h4
                  className="text-[13.5px] font-semibold tracking-[-0.01em]"
                  style={{ color: 'var(--op-text-1)' }}
                >
                  延迟分位数明细
                </h4>
                {clientCacheHit ? (
                  <span className="console-topbar-count">
                    缓存命中 {formatCompactNumber(clientCacheHit.ratioPct)}%（
                    {clientCacheHit.cachedCount}/{clientCacheHit.total}）
                  </span>
                ) : null}
                {hasCrossMachineMetric ? (
                  <span className="console-topbar-count">跨机估算含时钟误差</span>
                ) : null}
              </div>
              <span className="console-mono text-[11.5px]" style={{ color: 'var(--op-text-3)' }}>
                单位：ms
              </span>
            </div>

            {!hasMetricSamples ? (
              <div
                className="py-10 text-center text-[12.5px]"
                style={{ color: 'var(--op-text-3)' }}
              >
                当前窗口暂无延迟样本
              </div>
            ) : (
              <div className="console-perf-table console-flush-table">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="perf-col-name pl-4 sm:pl-5">指标</TableHead>
                      <TableHead className="perf-col-count text-right">样本数</TableHead>
                      <TableHead className="perf-col-num text-right">P50</TableHead>
                      <TableHead className="perf-col-num text-right">P95</TableHead>
                      <TableHead className="perf-col-num pr-4 text-right sm:pr-5">P99</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {metricEntries.map(([name, stats]) => {
                      const label = getMetricLabel(name);
                      const note = getMetricNote(name);
                      const emptyRow = stats.count <= 0;
                      const singleSample = stats.count === 1;
                      return (
                        <TableRow
                          key={name}
                          className={emptyRow || singleSample ? 'perf-row-empty' : undefined}
                        >
                          <TableCell
                            className="perf-col-name py-2.5 pl-4 font-medium whitespace-normal sm:pl-5"
                            style={{ color: 'var(--op-text-1)' }}
                          >
                            <div className="text-[12.5px]">{label}</div>
                            {note ? (
                              <p
                                className="mt-0.5 text-[11px] leading-snug font-normal"
                                style={{ color: 'var(--op-text-3)' }}
                              >
                                {note}
                              </p>
                            ) : null}
                          </TableCell>
                          <TableCell
                            className="perf-col-count console-mono py-2.5 text-right text-[12px]"
                            style={{ color: 'var(--op-text-2)' }}
                          >
                            <span className="perf-stat-label">样本数</span>
                            <span>{stats.count.toLocaleString('en-US')}</span>
                          </TableCell>
                          {emptyRow ? (
                            <TableCell
                              colSpan={3}
                              className="perf-col-empty py-2.5 pr-4 text-right text-[12px] sm:pr-5"
                              style={{ color: 'var(--op-text-3)' }}
                            >
                              暂无样本
                            </TableCell>
                          ) : singleSample ? (
                            <TableCell
                              colSpan={3}
                              className="perf-col-empty py-2.5 pr-4 text-right text-[12px] sm:pr-5"
                              style={{ color: 'var(--op-text-3)' }}
                            >
                              仅 1 次 · {formatLatencyMs(stats.p50)}
                            </TableCell>
                          ) : (
                            <>
                              <TableCell
                                className="perf-col-p50 perf-col-num console-mono py-2.5 text-right text-[12px] font-medium"
                                style={{ color: 'var(--op-accent)' }}
                              >
                                <span className="perf-stat-label">P50</span>
                                <span>{formatLatencyMs(stats.p50)}</span>
                              </TableCell>
                              <TableCell
                                className="perf-col-p95 perf-col-num console-mono py-2.5 text-right text-[12px] font-medium"
                                style={{ color: 'var(--op-text-1)' }}
                              >
                                <span className="perf-stat-label">P95</span>
                                <span>{formatLatencyMs(stats.p95)}</span>
                              </TableCell>
                              <TableCell
                                className="perf-col-p99 perf-col-num console-mono py-2.5 pr-4 text-right text-[12px] font-semibold sm:pr-5"
                                style={{ color: 'var(--op-text-1)' }}
                              >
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

          {/* Collapsible Full Runtime Resources Cabin */}
          <div className="op-card-recessed overflow-hidden">
            <button
              type="button"
              aria-expanded={resourcesOpen}
              aria-controls="perf-resources-panel"
              onClick={() => setResourcesOpen((prev) => !prev)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-2.5 text-left transition-colors hover:bg-[var(--op-hover)] sm:px-5"
            >
              <span className="flex items-center gap-2">
                <span
                  className="text-[12.5px] font-semibold"
                  style={{ color: 'var(--op-text-1)' }}
                >
                  全部运行资源明细
                </span>
                <span className="console-topbar-count">{resourceEntries.length} 项</span>
              </span>
              <span
                className="inline-flex items-center gap-1 text-[12px]"
                style={{ color: 'var(--op-text-3)' }}
              >
                {resourcesOpen ? '收起' : '展开'}
                <ChevronDown
                  className={`size-3.5 transition-transform duration-150 ${
                    resourcesOpen ? 'rotate-180' : ''
                  }`}
                  strokeWidth={1.7}
                />
              </span>
            </button>

            <div
              id="perf-resources-panel"
              hidden={!resourcesOpen}
              className="border-t px-4 py-3 sm:px-5"
              style={{
                borderColor: 'var(--op-border-subtle)',
                backgroundColor: 'var(--op-sheet)',
              }}
            >
              {resourceEntries.length === 0 ? (
                <p className="py-4 text-center text-[12px]" style={{ color: 'var(--op-text-3)' }}>
                  暂无运行资源数据
                </p>
              ) : (
                <div className="console-perf-resources">
                  <ListHoverPill selector=".console-resource-row" />
                  {resourceEntries.map(([key, value]) => {
                    const meta = getResourceMeta(key, value);
                    const formattedVal = formatResourceValue(key, value);
                    return (
                      <div
                        key={key}
                        className="console-resource-row flex min-w-0 items-center justify-between gap-2 border-b py-2 last:border-b-0"
                        style={{ borderColor: 'var(--op-border-subtle)' }}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="grid size-6 shrink-0 place-items-center rounded-[6px] border"
                            style={{
                              backgroundColor: 'var(--op-recessed)',
                              borderColor: 'var(--op-border-subtle)',
                              color: 'var(--op-text-2)',
                            }}
                          >
                            {meta.icon}
                          </span>
                          <div className="min-w-0">
                            <span
                              className="block truncate text-[12.5px]"
                              style={{ color: 'var(--op-text-2)' }}
                              title={meta.label}
                            >
                              {meta.label}
                            </span>
                            {meta.note ? (
                              <span
                                className="block text-[10.5px] leading-snug"
                                style={{ color: 'var(--op-text-3)' }}
                              >
                                {meta.note}
                              </span>
                            ) : null}
                          </div>
                        </div>
                        {meta.isBoolean ? (
                          <StatusDot
                            tone={meta.isOk ? 'ok' : 'err'}
                            label={formattedVal}
                            className="text-[12px]"
                          />
                        ) : (
                          <span
                            className="console-mono shrink-0 text-[12.5px] font-medium"
                            style={{ color: 'var(--op-text-1)' }}
                          >
                            {formattedVal}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
