import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, CircleAlert, ListChecks, LoaderCircle, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { copyText } from '../lib/format';
import { Link } from 'react-router-dom';
import { PageTopbar } from '../context/TopbarContext';
import { useTasks } from '../lib/tasks';
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@/components/ui/sheet';

const states = {
  running: { label: '进行中', Icon: LoaderCircle },
  done: { label: '已完成', Icon: CheckCircle2 },
  failed: { label: '失败', Icon: XCircle },
  verify: { label: '待核对', Icon: CircleAlert },
};
const filters = ['全部', '进行中', '需处理', '已完成'];

export function TasksPage() {
  const tasks = useTasks();
  const copyAddresses = async (addresses: string[]) => {
    if (await copyText(addresses.join('\n'))) toast.success(`已复制 ${addresses.length} 个地址`);
    else toast.error('无法访问剪贴板，请选择下方地址手动复制');
  };
  const [filter, setFilter] = useState('全部');
  const [selected, select] = useState<number>();
  const current = tasks.find(item => item.id === selected);
  const visible = tasks.filter(({ state }) => filter === '全部' || states[state].label === filter ||
    (filter === '需处理' && (state === 'failed' || state === 'verify')));
  return (
    <>
      <PageTopbar title="任务中心" flush badge={<span className="op-count-badge">{tasks.length}</span>} />
      <section className="ym-tasks">
        <header>
          <div><h2>本次会话</h2><p>显示最近 30 项操作，刷新页面或退出后清空。</p></div>
          <div className="ym-pills" role="group" aria-label="任务状态">
            {filters.map(name => <button key={name} aria-pressed={name === filter} onClick={() => setFilter(name)}>{name}</button>)}
          </div>
        </header>
        {!visible.length && <div className="ym-empty">
          <ListChecks size={30} strokeWidth={1.6} />
          <h3>{tasks.length ? '暂无符合条件的任务' : '暂无任务'}</h3>
          <p>批量生成邮箱、修改标签、检测 MX 和切换转发的结果会显示在这里。</p>
          <Link to="/accounts">前往主号管理 →</Link>
        </div>}
        {visible.map(task => {
          const { Icon, label } = states[task.state];
          return (
            <button key={task.id} className="ym-job" onClick={() => select(task.id)}>
              <span data-state={task.state}><Icon size={16} className={task.state === 'running' ? 'animate-spin' : ''} />{label}</span>
              <div><strong>{task.title}</strong><p>{task.subject}</p></div>
              <p>{task.summary}</p>
              <time>{new Date(task.started).toLocaleTimeString('zh-CN')}</time>
              <ArrowUpRight size={16} />
            </button>
          );
        })}
      </section>
      <Sheet open={Boolean(current)} onOpenChange={open => !open && select(undefined)}>
        <SheetContent className="ym-task-detail">
          <SheetTitle>{current?.title}</SheetTitle>
          <SheetDescription>{current?.subject}</SheetDescription>
          {current && <>
            <div className="ym-review"><strong>{states[current.state].label}</strong>{current.summary}</div>
            <time>{new Date(current.started).toLocaleString('zh-CN')}</time>
            {current.requestId && <Link to={'/audit?q=' + encodeURIComponent(current.requestId)}>按请求编号查审计 · {current.requestId} ↗</Link>}
            {!!current.addresses?.length && <section>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3>已生成地址 · {current.addresses.length}</h3>
                <Button variant="outline" size="sm" onClick={() => void copyAddresses(current.addresses ?? [])}>复制地址</Button>
              </div>
              <ol>{current.addresses.map(address => <li key={address}>{address}</li>)}</ol>
            </section>}
          </>}
        </SheetContent>
      </Sheet>
    </>
  );
}
