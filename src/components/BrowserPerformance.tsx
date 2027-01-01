import { useEffect, useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import { browserSamples, clearBrowserSamples, setBrowserSampling } from '../lib/browserPerformance';
import { watchVisibility } from '../lib/visibleMotion';
import { Button } from '@/components/ui/button';
import './browser-performance.css';

const pages = { aliases: '外部邮箱', vault: '自用收藏', inbox: '收件箱' };
const phases = { navigation: '页面切换', preview: '预览展开与收起', hover: '鼠标悬浮', scroll: '滚动' };
const ms = (n: number) => n.toFixed(1) + ' ms';
const memory = (n: number) => (n / 1048576).toFixed(1) + ' MiB';

function percentile(values: number[], q = .95) {
  if (!values.length) return '—';
  const sorted = [...values].sort((a, b) => a - b);
  return ms(sorted[Math.ceil(sorted.length * q) - 1]);
}

export function BrowserPerformance() {
  const [view, setView] = useState(browserSamples);
  const running = !!view?.running;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!running) return;
    let timer: number | undefined;
    const stop = watchVisibility(ref.current!, visible => {
      window.clearInterval(timer);
      if (!visible) return;
      setView(browserSamples());
      timer = window.setInterval(() => setView(browserSamples()), 2000);
    });
    return () => { stop(); window.clearInterval(timer); };
  }, [running]);

  return (
    <section aria-label="浏览器性能" ref={ref} className="r51-card console-lift browser-performance">
      <div className="browser-performance-title">
        <h2 className="r51-card-title"><Activity aria-hidden="true" size={16} />浏览器性能</h2>
        <span>{running ? '采样中' : view ? '已暂停' : '未开启'} · 仅本标签页，不上传</span>
        <div>
          <Button type="button" variant="outline" size="xs" onClick={() => {
            setBrowserSampling(!running);
            setView(browserSamples());
          }}>{running ? '暂停采样' : view ? '继续采样' : '开始采样'}</Button>
          {view && <Button type="button" variant="ghost" size="xs" onClick={() => {
            clearBrowserSamples();
            setView(browserSamples());
          }}>清空样本</Button>}
        </div>
      </div>
      {view && <Readings view={view} />}
    </section>
  );
}

function Readings({ view }: { view: NonNullable<ReturnType<typeof browserSamples>> }) {
  const { frames, heap, peakHeap, longTasks, longTasksSupported, routes, interactions, animations } = view;
  const elapsed = frames.reduce((sum, interval) => sum + interval, 0);
  return <>
    <dl className="browser-performance-stats tabular-nums">
      <div>
        <dt>交互帧率 · FPS</dt>
        <dd>{elapsed ? (1000 * frames.length / elapsed).toFixed(1) : '—'}</dd>
        <dd>{frames.length ? '帧间隔 P95 ' + percentile(frames) : '等待交互'}</dd>
      </div>
      <div>
        <dt>长任务 · ≥ 50 ms</dt>
        <dd>{longTasksSupported ? longTasks + ' 次' : '—'}</dd>
        <dd>{!longTasksSupported ? '浏览器未提供' : longTasks ? '最长 ' + ms(view.longest) : '暂无长任务'}</dd>
      </div>
      <div>
        <dt>JS 堆占用 · 估算</dt>
        <dd>{heap === null ? '—' : memory(heap)}</dd>
        <dd>{heap === null ? '无可用读数' : '采样峰值 ' + memory(peakHeap)}</dd>
      </div>
    </dl>
    <h3>页面切换耗时</h3>
    <dl className="browser-performance-routes tabular-nums">
      {(Object.keys(pages) as Array<keyof typeof pages>).map(key => {
        const times = routes[key];
        const latest = times[times.length - 1];
        const ready = times.map(t => t.ready);
        return <div key={key}>
          <dt>{pages[key]} · {times.length} 次</dt>
          {!latest ? <dd>等待侧栏切换</dd> : <>
            <dd>内容就绪 {ms(latest.ready)}</dd>
            {times.length > 1 && <dd>就绪 P50 {percentile(ready, .5)} · P95 {percentile(ready)}</dd>}
            <dd>请求 {latest.request === null ? '—' : ms(latest.request)} · 准备 {ms(Math.max(0, latest.ready - (latest.request ?? 0)))}</dd>
          </>}
        </div>;
      })}
    </dl>
    <h3>交互帧间隔</h3>
    <dl className="browser-performance-phases tabular-nums">
      {(Object.keys(phases) as Array<keyof typeof phases>).map(key => {
        const values = interactions[key];
        return <div key={key}>
          <dt>{phases[key]}</dt>
          <dd>{values.length ? 'P95 ' + percentile(values) : '等待交互'}</dd>
          {values.length > 0 && <>
            <dd>超过 25 ms 占 {(100 * values.filter(v => v > 25).length / values.length).toFixed(1)}%</dd>
            <dd>{values.length} 个间隔 · ≥ 250 ms 共 {values.filter(v => v >= 250).length} 次</dd>
          </>}
        </div>;
      })}
    </dl>
    {(animations.open.length + animations.close.length + animations.cancelled) > 0 &&
      <p className="browser-performance-scheduling">预览动画完成回调 P95 · 展开 {percentile(animations.open)} · 收起 {percentile(animations.close)} · 取消 {animations.cancelled} 次</p>}
    <details className="browser-performance-detail">
      <summary>采样说明</summary>
      <p>开启后可切换页面操作，再回到这里查看。后台自动暂停，刷新或退出后关闭并清空。</p>
      <p>内容就绪从点击侧栏计到列表或空状态写入页面结构，不含后续绘制时间。请求未单独测得时显示 —，其余耗时计入准备。每页保留最近 30 次。</p>
      <p>帧率按交互期间的回调间隔估算，每类保留 600 个间隔。预览展开和收起各保留 30 次完成耗时。JS 堆可能由多个页面共享。</p>
    </details>
  </>;
}
