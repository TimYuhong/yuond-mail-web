import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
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
import { api } from '../lib/api';
import { formatShortTime } from '../lib/format';
import type { AuditEntry } from '../lib/types';

export function AuditPage() {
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
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <Card className="p-5">
        <SectionCardHeading
          title="操作审计"
          subtitle="管理员与接口的关键变更记录"
          badge={`${total} 条`}
          rightSlot={
            <Button type="button" variant="outline" size="sm" onClick={loadAudit}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
          }
        />
      </Card>

      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">时间</TableHead>
              <TableHead>操作</TableHead>
              <TableHead className="hidden md:table-cell">目标</TableHead>
              <TableHead className="hidden sm:table-cell">结果</TableHead>
              <TableHead className="pr-4">详情</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && items.length === 0 ? (
              Array.from({ length: 6 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={5} className="py-3.5">
                    <Skeleton className="h-4 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : items.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={5}
                  className="py-14 text-center text-sm"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  暂无审计记录
                </TableCell>
              </TableRow>
            ) : (
              items.map((row, idx) => {
                const ok = row.status === 'success' || row.status === 'ok';
                return (
                  <TableRow key={row.id || idx}>
                    <TableCell
                      className="pl-4 text-xs tabular-nums"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {formatShortTime(row.created_at)}
                    </TableCell>
                    <TableCell className="text-xs font-medium">{row.action || '—'}</TableCell>
                    <TableCell
                      className="hidden text-xs tabular-nums md:table-cell"
                      style={{ color: 'var(--ds-text-subtle)' }}
                    >
                      {row.target_type || ''} {row.target_id || ''}
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <span
                        className="inline-flex rounded-[var(--ds-radius-pill)] px-2 py-0.5 text-[length:var(--ds-font-xs)] font-medium"
                        style={
                          ok
                            ? {
                                backgroundColor: 'var(--ds-status-success-bg)',
                                color: 'var(--ds-status-success-text)',
                              }
                            : {
                                backgroundColor: 'var(--ds-status-danger-soft)',
                                color: 'var(--ds-status-danger-text)',
                              }
                        }
                      >
                        {row.status || '—'}
                      </span>
                    </TableCell>
                    <TableCell
                      className="max-w-[320px] truncate pr-4 text-xs"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      {row.message || row.ip ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="cursor-help">{row.message || row.ip}</span>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-[360px] break-all">
                            {row.message || row.ip}
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        '—'
                      )}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>

        <CardFooter
          className="flex items-center justify-between border-t px-4 py-3 text-xs"
          style={{ borderColor: 'var(--ds-border-default)', color: 'var(--ds-text-muted)' }}
        >
          <span className="tabular-nums">第 {page + 1} 页</span>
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
