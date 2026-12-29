import { useState } from 'react';
import { ListChecks, ListFilter, RotateCcw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { ConsoleEmptyState } from '@/components/ConsoleEmptyState';
import { ConsoleFilter } from '@/components/ConsoleFilter';
import { InlineCopyButton } from '@/components/InlineCopyButton';
import { StatusDot } from '@/components/MailBadges';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PageTopbar } from '../context/TopbarContext';
import { formatShortTime } from '../lib/format';
import { useTasks, type Task } from '../lib/tasks';
import './console-layout.css';

const TABLE_ID = 'tasks-table-panel';
const STATUS = {
  running: { label: '进行中', tone: 'muted' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  verify: { label: '待核对', tone: 'warn' },
} as const;
const FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'running', label: '进行中' },
  { value: 'attention', label: '需处理' },
  { value: 'done', label: '已完成' },
] as const;
type Filter = (typeof FILTERS)[number]['value'];

function TaskDetails({ task, close }: { task: Task; close: () => void }) {
  const { title, subject, started, state, summary, requestId, addresses } = task;
  return (
    <>
      <DialogHeader className="gap-1 pr-7 text-left">
        <DialogTitle className="text-[15px] leading-snug font-semibold">{title}</DialogTitle>
        <DialogDescription className="text-xs leading-relaxed [overflow-wrap:anywhere]">
          {subject}
        </DialogDescription>
      </DialogHeader>
      <dl className="console-detail-list text-xs">
        <div className="console-detail-row">
          <dt className="console-detail-key">开始时间</dt>
          <dd className="console-detail-val console-mono">{new Date(started).toLocaleString('zh-CN')}</dd>
        </div>
        <div className="console-detail-row">
          <dt className="console-detail-key">任务状态</dt>
          <dd className="console-detail-val"><StatusDot {...STATUS[state]} /></dd>
        </div>
        <div className="console-detail-row">
          <dt className="console-detail-key">执行结果</dt>
          <dd className="console-detail-val" role="status">{summary}</dd>
        </div>
        {requestId && (
          <div className="console-detail-row">
            <dt className="console-detail-key">请求编号</dt>
            <dd className="console-detail-val console-mono">{requestId}</dd>
          </div>
        )}
      </dl>
      {!!addresses?.length && (
        <section className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="console-detail-label">已生成地址 · {addresses.length}</h3>
            <InlineCopyButton value={addresses.join('\n')} label="复制地址" text="复制地址" />
          </div>
          <pre className="console-detail-json console-mono" tabIndex={0}>{addresses.join('\n')}</pre>
        </section>
      )}
      <DialogFooter>
        {requestId && (
          <Button asChild variant="outline" size="sm">
            <Link to={'/audit?q=' + encodeURIComponent(requestId)}>查看操作审计</Link>
          </Button>
        )}
        <Button size="sm" onClick={close}>关闭</Button>
      </DialogFooter>
    </>
  );
}

export function TasksPage() {
  const tasks = useTasks();
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, select] = useState<number>();
  const current = tasks.find((task) => task.id === selected);
  const visible = tasks.filter(({ state }) => filter === 'all' || state === filter ||
    (filter === 'attention' && (state === 'failed' || state === 'verify')));
  const filtered = filter !== 'all';
  const close = () => select(undefined);

  return (
    <BlurFade duration={0.25} offset={3} blur="2px" className="console-flush-page">
      <PageTopbar title="任务中心" flush badge={<span className="console-topbar-count">{tasks.length} 项</span>} />
      <div className="op-toolbar-strip flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium text-[var(--op-text-1)]">本次会话</span>
          <span className="text-xs text-[var(--op-text-3)]">保留最近 30 项任务，刷新或退出后清空</span>
        </div>
        <ConsoleFilter
          label="任务状态"
          controls={TABLE_ID}
          options={FILTERS}
          value={filter}
          onChange={setFilter}
        />
      </div>
      <div id={TABLE_ID} className="console-flush-table @container">
        {visible.length === 0 ? (
          <ConsoleEmptyState
            icon={filtered ? <ListFilter className="size-5" strokeWidth={1.7} /> : <ListChecks className="size-5" strokeWidth={1.7} />}
            title={filtered ? '暂无符合条件的任务' : '暂无任务'}
            description={filtered ? '切换到全部，查看本次会话中的其他任务。' : '批量生成邮箱、修改标签、检测 MX 和切换转发的结果会显示在这里。'}
            actions={filtered ? (
              <Button variant="outline" size="xs" onClick={() => setFilter('all')}>
                <RotateCcw className="size-3.5" />清空筛选
              </Button>
            ) : (
              <Button asChild variant="outline" size="sm"><Link to="/accounts">前往主号管理</Link></Button>
            )}
          />
        ) : (
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead className="hidden w-36 pl-5 @2xl:table-cell">开始时间</TableHead>
                <TableHead className="pl-3 @2xl:w-1/3 @2xl:pl-2">任务 / 对象</TableHead>
                <TableHead className="w-20">状态</TableHead>
                <TableHead className="hidden @2xl:table-cell">执行结果</TableHead>
                <TableHead className="w-16 pr-3 text-right @2xl:w-20 @2xl:pr-5">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((task) => {
                const time = formatShortTime(new Date(task.started).toISOString());
                return (
                  <TableRow key={task.id} className="cursor-pointer" onClick={() => select(task.id)}>
                    <TableCell className="console-mono hidden pl-5 @2xl:table-cell">
                      <span className="text-xs text-[var(--op-text-3)]">{time}</span>
                    </TableCell>
                    <TableCell className="py-2.5 pl-3 whitespace-normal [overflow-wrap:anywhere] @2xl:pl-2">
                      <span className="font-medium">{task.title}</span>
                      <p className="text-xs text-[var(--op-text-3)]">{task.subject}</p>
                      <p className="mt-1 text-xs text-[var(--op-text-2)] @2xl:hidden">{task.summary}</p>
                      <span className="console-mono text-xs text-[var(--op-text-3)] @2xl:hidden">{time}</span>
                    </TableCell>
                    <TableCell><StatusDot {...STATUS[task.state]} /></TableCell>
                    <TableCell className="hidden whitespace-normal [overflow-wrap:anywhere] @2xl:table-cell">
                      {task.summary}
                    </TableCell>
                    <TableCell className="pr-3 text-right @2xl:pr-5">
                      <Button variant="outline" size="xs" aria-label={`查看${task.title}详情，${task.subject}`}
                        onClick={(event) => { event.stopPropagation(); select(task.id); }}>
                        详情
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
      <footer className="op-table-footer text-xs text-[var(--op-text-3)] tabular-nums" role="status">
        {filtered ? `匹配 ${visible.length} 项，共 ${tasks.length} 项` : `共 ${tasks.length} 项任务`}
      </footer>
      <Dialog open={Boolean(current)} onOpenChange={(open) => { if (!open) close(); }}>
        <DialogContent className="max-h-[88dvh] gap-3 overflow-y-auto p-4 sm:max-w-[620px] sm:p-5">
          {current && <TaskDetails task={current} close={close} />}
        </DialogContent>
      </Dialog>
    </BlurFade>
  );
}
