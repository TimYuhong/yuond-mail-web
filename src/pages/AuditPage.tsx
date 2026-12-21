import { useCallback, useEffect, useState } from 'react';
import { Copy, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card, CardFooter } from '@/components/ui/card';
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
import { SectionCardHeading } from '@/design-system/patterns';
import { StatusPill } from '../components/MailBadges';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import type { AuditEntry } from '../lib/types';
import './console-layout.css';

const ACTION_LABELS: Record<string, string> = {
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

function actionLabel(action?: string): string {
  const raw = (action || '').trim();
  if (!raw) return '—';
  const key = normalizeKey(raw);
  const candidates = [
    key,
    key.replace(/^api_/, ''),
    key.replace(/^(auth|admin)_/, ''),
    key.replace(/^accounts?_/, 'account_').replace(/^aliases?_/, 'alias_'),
  ];
  for (const candidate of candidates) {
    if (ACTION_LABELS[candidate]) return ACTION_LABELS[candidate];
  }
  return raw;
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
  tone: 'success' | 'danger' | 'neutral';
} {
  const key = normalizeKey(result);
  if (['success', 'ok', 'succeeded', 'true', 'allow', 'allowed'].includes(key)) {
    return { label: '成功', tone: 'success' };
  }
  if (['failure', 'failed', 'error', 'denied', 'forbidden', 'false'].includes(key)) {
    return { label: '失败', tone: 'danger' };
  }
  return { label: result?.trim() || '—', tone: 'neutral' };
}

export function AuditPage() {
  const { copyWithFeedback } = useAuth();
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const limit = 40;

  const loadAudit = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listAudit(limit, page * limit);
      setItems(res.items);
      setTotal(res.pagination.total || res.items.length);
      setHasMore(Boolean(res.pagination.has_more));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '加载审计日志失败');
    } finally {
      setLoading(false);
    }
  }, [page]);

  useEffect(() => {
    loadAudit();
  }, [loadAudit]);

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="console-audit-scope space-y-3 sm:space-y-4">
      <Card className="gap-0 p-4 sm:p-5">
        <SectionCardHeading
          className="ds-tabular-badge ds-heading-safe items-center"
          title="操作审计"
          subtitle="关键变更记录"
          badge={`${total} 条`}
          rightSlot={
            <Button type="button" variant="outline" size="xs" className="h-7 px-2.5" onClick={loadAudit}>
              <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.7} />
              刷新
            </Button>
          }
        />
      </Card>

      <Card className="console-audit-table gap-0 overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="audit-col-time h-9 pl-4 whitespace-nowrap">时间</TableHead>
              <TableHead className="audit-col-user h-9 whitespace-nowrap">管理员</TableHead>
              <TableHead className="audit-col-action h-9">操作</TableHead>
              <TableHead className="audit-col-resource h-9 whitespace-nowrap">对象</TableHead>
              <TableHead className="audit-col-result h-9 whitespace-nowrap">结果</TableHead>
              <TableHead className="audit-col-reqid h-9 pr-4 whitespace-nowrap">请求编号</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && items.length === 0 ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i} className="audit-row-state">
                  <TableCell colSpan={6} className="py-3">
                    <Skeleton className="h-4 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : items.length === 0 ? (
              <TableRow className="audit-row-state">
                <TableCell
                  colSpan={6}
                  className="py-12 text-center text-sm"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  暂无审计记录
                </TableCell>
              </TableRow>
            ) : (
              items.map((row, idx) => {
                const result = resultInfo(row.result);
                return (
                  <TableRow key={`${row.id}-${idx}`}>
                    <TableCell
                      className="audit-col-time py-2.5 pl-4 text-xs tabular-nums whitespace-nowrap"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {formatShortTime(row.created_at)}
                    </TableCell>
                    <TableCell
                      className="audit-col-user py-2.5 text-xs whitespace-nowrap"
                      style={{ fontFamily: 'var(--ds-font-prose)' }}
                    >
                      <span className="audit-field-label">管理员</span>
                      <span>{row.username || '—'}</span>
                    </TableCell>
                    <TableCell className="audit-col-action py-2.5 text-xs font-medium whitespace-normal">
                      {actionLabel(row.action)}
                    </TableCell>
                    <TableCell
                      className="audit-col-resource py-2.5 text-xs whitespace-nowrap"
                      style={{ color: 'var(--ds-text-subtle)' }}
                    >
                      <span className="audit-field-label">对象</span>
                      <span>{formatResource(row)}</span>
                    </TableCell>
                    <TableCell className="audit-col-result py-2.5 whitespace-nowrap">
                      <StatusPill tone={result.tone} bordered>
                        {result.label}
                      </StatusPill>
                    </TableCell>
                    <TableCell className="audit-col-reqid py-2.5 pr-4 text-xs whitespace-normal">
                      <span className="audit-field-label shrink-0">编号</span>
                      {row.request_id ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="link"
                              size="xs"
                              className="inline-flex h-auto max-w-full min-w-0 items-start justify-start gap-1 whitespace-normal p-0 text-left text-[length:var(--ds-font-xs)] font-normal leading-snug"
                              style={{ fontFamily: 'var(--ds-font-mono)' }}
                              onClick={() =>
                                copyWithFeedback(row.request_id || '', '已复制请求编号')
                              }
                            >
                              <span className="min-w-0 break-all">{row.request_id}</span>
                              <Copy className="mt-0.5 size-3 shrink-0 opacity-70" strokeWidth={1.7} />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-[320px] break-all">
                            {row.request_id} · 点击复制
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        <span style={{ color: 'var(--ds-text-muted)' }}>—</span>
                      )}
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
          <span className="tabular-nums">共 {total} 条 · 第 {page + 1} 页</span>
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
    </BlurFade>
  );
}
