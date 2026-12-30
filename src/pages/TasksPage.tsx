import { ListHoverPill } from '@/components/ListHoverPill';
import { modalLoaders } from '../lib/modalLoaders';
import { useListTransition } from '@/hooks/useListTransition';
import { memo, useEffect, useRef, useState } from 'react';
import { CircleCheck, CircleAlert, Clock3, ListChecks, ListFilter, Plus, RotateCcw } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { ConsoleEmptyState } from '@/components/ConsoleEmptyState';
import { ConsoleStats } from '@/components/ConsoleStats';
import { InlineCopyButton } from '@/components/InlineCopyButton';
import { StatusDot, StatusPill } from '@/components/MailBadges';
import { Button } from '@/components/ui/button';
import { ConsoleDetailDialog } from '@/components/ConsoleDetailDialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PageTopbar } from '../context/TopbarContext';
import { ConsoleSearch } from '@/components/ConsoleSearch';
import { Progress } from '@/components/ui/progress';
import { useLazyModals } from '../hooks/useLazyModals';
import { toast } from 'sonner';
import { api } from '../lib/api';
import type { Account } from '../lib/types';
import { TaskFlight } from '../components/TaskFlight';
import { formatShortTime, isCustomAccount } from '../lib/format';
import { needsAttention, useTasks, type Task } from '../lib/tasks';
import './console-layout.css';
import './list-panel.css';
import './task-list.css';

const TABLE_ID = 'tasks-table-panel';
const STATUS = {
  running: { label: '进行中', tone: 'muted' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  verify: { label: '待核对', tone: 'warn' },
} as const;
const FILTERS = [
  { value: 'all', label: '全部', Icon: ListChecks },
  { value: 'running', label: '进行中', Icon: Clock3 },
  { value: 'attention', label: '需处理', Icon: CircleAlert },
  { value: 'done', label: '已完成', Icon: CircleCheck },
] as const;
type Filter = (typeof FILTERS)[number]['value'];

function TaskResult({ task }: { task: Task }) {
  const { progress } = task;
  return (
    <>
      <span>{task.summary}</span>
      {progress && task.state === 'running' && (
        <Progress className="mt-1.5 h-[5px]" value={progress.completed} max={progress.total} aria-label={task.title} />
      )}
    </>
  );
}

function TaskDetails({ task }: { task: Task }) {
  const { started, state, requestId, addresses } = task;
  return (
    <>
      <dl className="console-detail-list text-xs">
        <ListHoverPill tag="div" selector=".console-detail-row" />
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
          <dd className="console-detail-val" role="status"><TaskResult task={task} /></dd>
        </div>
        {requestId && (
          <div className="console-detail-row">
            <dt className="console-detail-key">请求编号</dt>
            <dd className="console-detail-val console-mono flex min-w-0 items-center gap-2">
              <bdi className="min-w-0 break-all">{requestId}</bdi>
              <InlineCopyButton value={requestId} label="复制请求编号" variant="ghost" />
            </dd>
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
    </>
  );
}

const TaskRow = memo(function TaskRow({ task, select }: {
  task: Task; select: (id: number) => void;
}) {
  const started = new Date(task.started).toISOString();
  return (
    <TableRow className="console-task-row cursor-pointer" onClick={() => select(task.id)}>
      <TableCell className="task-name">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium" title={task.title}>{task.title}</span>
          <span className="console-mono shrink-0 text-xs text-[var(--op-text-3)]">T-{task.id}</span>
        </div>
      </TableCell>
      <TableCell className="task-subject">
        <bdi className="block truncate" title={task.subject}>{task.subject}</bdi>
      </TableCell>
      <TableCell className="task-status">
        <StatusPill tone={task.state === 'done' ? 'success' : task.state === 'failed' ? 'danger' :
          task.state === 'verify' ? 'warning' : 'info'}>
          <StatusDot {...STATUS[task.state]} />
        </StatusPill>
      </TableCell>
      <TableCell className="task-result">
        <div className="task-result-line" title={task.summary}><TaskResult task={task} /></div>
      </TableCell>
      <TableCell className="task-time">
        <time dateTime={started} className="console-mono text-xs text-[var(--op-text-3)]">{formatShortTime(started)}</time>
      </TableCell>
      <TableCell className="task-details text-right">
        <Button variant="outline" size="xs" aria-label={`查看${task.title}详情，${task.subject}`}
          onClick={(event) => { event.stopPropagation(); select(task.id); }}>
          详情
        </Button>
      </TableCell>
    </TableRow>
  );
});

export function TasksPage() {
  const tasks = useTasks();
  const [params, setParams] = useSearchParams();
  const filter = FILTERS.find(option => option.value === params.get('filter'))?.value ?? 'all';
  const setFilter = (value: Filter) => setParams(value === 'all' ? {} : { filter: value }, { replace: true });
  const [selected, select] = useState<number>();
  const current = tasks.find((task) => task.id === selected);
  const [query, setQuery] = useState('');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useListTransition(panel, filter);
  const request = useRef<AbortController | null>(null);
  const modals = useLazyModals(modalLoaders);
  useEffect(() => () => request.current?.abort(), []);

  async function startBatch() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      const list = await api.listAccounts(controller.signal);
      if (controller.signal.aborted) return;
      const eligible = list.filter((account) => isCustomAccount(account) && account.enabled);
      if (!eligible.length) {
        toast.error('请先在主号管理中启用一个自建域名');
        return;
      }
      setAccounts(eligible);
      await modals.open('alias', 'tasks-batch');
    } catch (error) {
      if (!controller.signal.aborted) toast.error(error instanceof Error ? error.message : '主号加载失败');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  const keyword = query.trim().toLowerCase();
  const groups = {
    all: tasks,
    running: tasks.filter((task) => task.state === 'running'),
    attention: tasks.filter(needsAttention),
    done: tasks.filter((task) => task.state === 'done'),
  };
  const visible = groups[filter].filter((task) => !keyword ||
    [task.title, task.subject, task.requestId, `T-${task.id}`, task.summary].some((entry) =>
      entry?.toLowerCase().includes(keyword)) ||
    task.addresses?.some((address) => address.toLowerCase().includes(keyword)));
  const filtered = filter !== 'all' || Boolean(keyword);
  const reset = () => { setQuery(''); setFilter('all'); };
  const close = () => select(undefined);

  return (
    <div className="console-flush-page console-list-page @container">
      <PageTopbar title="任务中心" flush badge={<span className="console-topbar-count">{tasks.length} 项</span>}
        actions={
          <Button size="sm" {...modals.preload('alias')} onClick={startBatch} aria-busy={loading} disabled={loading} className="text-xs">
            <Plus className="size-3.5" />{loading ? '加载中…' : '批量生成'}
          </Button>
        }
      />
      <section className="op-toolbar-strip task-list-tools flex flex-wrap items-center gap-2.5" aria-label="本次会话">
        <ConsoleStats<Filter> label="任务状态" controls={TABLE_ID}
          options={FILTERS.map(option => ({ ...option, count: groups[option.value].length }))}
          value={filter} onChange={setFilter} />
        <ConsoleSearch className="flex-1 @3xl:max-w-[340px]" label="搜索任务" placeholder="搜索任务、编号、域名或邮箱…" value={query}
          onChange={setQuery} onClear={() => setQuery('')} />
      </section>
      {modals.loaded.alias && (
        <modals.loaded.alias open={modals.openKey === 'alias'} accounts={accounts} initialMode="random"
          onOpenChange={(open) => modals.onOpenChange('alias', open)} onSuccess={reset} />
      )}
      <div className="console-list-panel task-list-panel">
        <div ref={panel} id={TABLE_ID} className="console-flush-table console-tasks-table @container">
          {visible.length === 0 ? (
            <ConsoleEmptyState
              icon={filtered ? <ListFilter className="size-5" strokeWidth={1.7} /> : <TaskFlight />}
              title={filtered ? '暂无符合条件的任务' : '暂无任务'}
              description={filtered ? '试试其他关键词，或清空筛选查看本次会话的所有任务。' : '批量生成邮箱、修改标签、检测 MX 和切换转发的结果会显示在这里。'}
              actions={filtered ? (
                <Button variant="outline" size="xs" onClick={reset}>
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
                  <TableHead className="task-name">任务名称 / 编号</TableHead>
                  <TableHead className="task-subject">对象</TableHead>
                  <TableHead className="task-status">状态</TableHead>
                  <TableHead>执行结果</TableHead>
                  <TableHead className="task-time">开始时间</TableHead>
                  <TableHead className="task-details text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map(task => <TaskRow key={task.id} task={task} select={select} />)}
              </TableBody>
            </Table>
          )}
        </div>
        <footer className="op-table-footer flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-[var(--op-text-3)] tabular-nums" role="status">
          {filtered ? `匹配 ${visible.length} 项，共 ${tasks.length} 项` : `共 ${tasks.length} 项任务`}
          <span>本标签页保留最近 30 项摘要，退出后清空</span>
        </footer>
      </div>
      <ConsoleDetailDialog
        open={Boolean(current)}
        onClose={close}
        title={current?.title ?? '任务详情'}
        description={current && `T-${current.id} · ${current.subject}`}
        actions={current?.requestId && (
          <Button asChild variant="outline" size="sm">
            <Link to={'/audit?q=' + encodeURIComponent(current.requestId)}>查看操作审计</Link>
          </Button>
        )}
      >
        {current && <TaskDetails task={current} />}
      </ConsoleDetailDialog>
    </div>
  );
}
