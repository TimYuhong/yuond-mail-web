import { useEffect, useRef, useState } from 'react';
import { CircleCheck, CircleAlert, Clock3, ListChecks, ListFilter, Plus, RotateCcw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { ConsoleEmptyState } from '@/components/ConsoleEmptyState';
import { ConsoleFilter } from '@/components/ConsoleFilter';
import { InlineCopyButton } from '@/components/InlineCopyButton';
import { StatusDot, StatusPill } from '@/components/MailBadges';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PageTopbar } from '../context/TopbarContext';
import { ConsoleSearch } from '@/components/ConsoleSearch';
import { StatValue } from '@/components/StatValue';
import { Progress } from '@/components/ui/progress';
import { useLazyModals } from '../hooks/useLazyModals';
import { toast } from 'sonner';
import { api } from '../lib/api';
import type { Account } from '../lib/types';
import { TaskFlight } from '../components/TaskFlight';
import { formatShortTime, isCustomAccount } from '../lib/format';
import { needsAttention, useTasks, type Task } from '../lib/tasks';
import './console-layout.css';

const TABLE_ID = 'tasks-table-panel';
const STATUS = {
  running: { label: '进行中', tone: 'muted' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  verify: { label: '待核对', tone: 'warn' },
} as const;
const FILTERS = [
  { value: 'all', label: '全部', Icon: ListChecks },
  { value: 'attention', label: '需处理', Icon: CircleAlert },
  { value: 'running', label: '进行中', Icon: Clock3 },
  { value: 'done', label: '已完成', Icon: CircleCheck },
] as const;
type Filter = (typeof FILTERS)[number]['value'];

const loaders = {
  alias: () => import('../components/AliasCreateModal').then((m) => m.AliasCreateModal),
};

function TaskResult({ task }: { task: Task }) {
  const { progress } = task;
  return (
    <>
      {task.summary}
      {progress && task.state === 'running' && (
        <Progress className="mt-1.5 h-[5px]" value={progress.completed} max={progress.total} aria-label={task.title} />
      )}
    </>
  );
}

function TaskDetails({ task, close }: { task: Task; close: () => void }) {
  const { title, subject, started, state, requestId, addresses } = task;
  return (
    <>
      <DialogHeader className="gap-1 pr-7 text-left">
        <DialogTitle className="text-[15px] leading-snug font-semibold">{title}</DialogTitle>
        <DialogDescription className="text-xs leading-relaxed [overflow-wrap:anywhere]">
          T-{task.id} · {subject}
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
          <dd className="console-detail-val" role="status"><TaskResult task={task} /></dd>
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
  const [query, setQuery] = useState('');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const modals = useLazyModals(loaders);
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
  const matches = tasks.filter((task) => !keyword ||
    [task.title, task.subject, task.requestId, `T-${task.id}`, task.summary].some((entry) =>
      entry?.toLowerCase().includes(keyword)) ||
    task.addresses?.some((address) => address.toLowerCase().includes(keyword)));
  const groups = {
    all: matches,
    running: matches.filter((task) => task.state === 'running'),
    attention: matches.filter(needsAttention),
    done: matches.filter((task) => task.state === 'done'),
  };
  const visible = groups[filter];
  const filtered = filter !== 'all' || Boolean(keyword);
  const reset = () => { setQuery(''); setFilter('all'); };
  const close = () => select(undefined);

  return (
    <BlurFade duration={0.25} offset={3} blur="2px" className="console-flush-page @container">
      <PageTopbar title="任务中心" flush badge={<span className="console-topbar-count">{tasks.length} 项</span>}
        actions={
          <Button size="sm" onClick={startBatch} aria-busy={loading} disabled={loading} className="text-xs">
            <Plus className="size-3.5" />{loading ? '加载中…' : '批量生成'}
          </Button>
        }
      />
      <section className="op-toolbar-strip" aria-label="本次会话">
        <div className="console-task-summary op-card">
          <ConsoleFilter<Filter>
            label="任务状态"
            className="console-task-stats"
            controls={TABLE_ID}
            options={FILTERS.map(({ value, label, Icon }) => ({
              value, name: `${label} ${groups[value].length} 项`,
              label: (
                <>
                  <span className="inline-flex items-center gap-1.5">
                    <Icon data-filter={value} className="hidden size-4 @md:inline" strokeWidth={1.7} aria-hidden="true" />{label}
                  </span>
                  <StatValue value={groups[value].length} />
                </>
              ),
            }))}
            value={filter}
            onChange={setFilter}
          />
          <TaskFlight />
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13px] font-medium text-[var(--op-text-1)]">{FILTERS.find(option => option.value === filter)?.label}任务</span>
            <span className="text-xs text-[var(--op-text-3)]">本次会话保留最近 30 项，刷新或退出后清空</span>
          </div>
          <div className="relative flex min-w-0 flex-auto items-center @2xl:max-w-[360px]">
            <ConsoleSearch label="搜索任务" placeholder="搜索任务、编号、域名或邮箱…" value={query}
              onChange={setQuery} onClear={() => setQuery('')} />
          </div>
        </div>
      </section>
      {modals.loaded.alias && (
        <modals.loaded.alias open={modals.openKey === 'alias'} accounts={accounts} initialMode="random"
          onOpenChange={(open) => modals.onOpenChange('alias', open)} onSuccess={reset} />
      )}
      <div id={TABLE_ID} className="console-flush-table @container">
        {visible.length === 0 ? (
          <ConsoleEmptyState
            icon={filtered ? <ListFilter className="size-5" strokeWidth={1.7} /> : <ListChecks className="size-5" strokeWidth={1.7} />}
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
                      <span className="font-medium">{task.title}</span> <span className="console-mono text-xs text-[var(--op-text-3)]">T-{task.id}</span>
                      <p className="text-xs text-[var(--op-text-3)]">{task.subject}</p>
                      <div className="mt-1 text-xs text-[var(--op-text-2)] @2xl:hidden"><TaskResult task={task} /></div>
                      <span className="console-mono text-xs text-[var(--op-text-3)] @2xl:hidden">{time}</span>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={task.state === 'done' ? 'success' : task.state === 'failed' ? 'danger' :
                        task.state === 'verify' ? 'warning' : 'info'}>
                        <StatusDot {...STATUS[task.state]} />
                      </StatusPill>
                    </TableCell>
                    <TableCell className="hidden whitespace-normal [overflow-wrap:anywhere] @2xl:table-cell">
                      <TaskResult task={task} />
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
