import { useEffect, useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import { browserSamples, clearBrowserSamples, setBrowserSampling } from '../lib/browserPerformance';
import { watchVisibility } from '../lib/visibleMotion';
import { Button } from '@/components/ui/button';
import './browser-performance.css';

const pages = { aliases: '外部邮箱', vault: '自用收藏', inbox: '收件箱' };
const phases = { navigation: '页面切换', preview: '预览展开与收起', hover: '鼠标悬浮', scroll: '滚动' };

function quantile(values: number[], q: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * q) - 1];
}

const ms = (n: number) => n.toFixed(1) + ' ms';
const memory = (n: number) => (n / 1048576).toFixed(1) + ' MiB';

export function BrowserPerformance() {
  const [view, setView] = useState(browserSamples);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!view.running) return;
    let timer: number | undefined;
    const stop = watchVisibility(ref.current!, visible => {
      window.clearInterval(timer);
      if (!visible) return;
      setView(browserSamples());
      timer = window.setInterval(() => setView(browserSamples()), 2000);
    });
    return () => { stop(); window.clearInterval(timer); };
  }, [view.running]);

  const { frames, heap, peakHeap, longTasks, longTasksSupported, routes, running, latest, interactions } = view;
  const { scheduling, animations } = view;
  const elapsed = frames.reduce((sum, interval) => sum + interval, 0);
  const fps = elapsed ? (1000 * frames.length / elapsed).toFixed(1) : '—';
  return (
    <section aria-label="浏览器性能" ref={ref} className="r51-card console-lift browser-performance">
      <div className="browser-performance-title">
        <h2 className="r51-card-title"><Activity aria-hidden="true" size={16} />浏览器性能</h2>
        <span>{running ? '采样中' : '已暂停'} · 仅本标签页，不上传</span>
        <div>
          <Button type="button" variant="outline" size="xs" onClick={() => {
            setBrowserSampling(!running);
            setView(browserSamples());
          }}>{running ? '暂停采样' : '继续采样'}</Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => {
            clearBrowserSamples();
            setView(browserSamples());
          }}>清空样本</Button>
        </div>
      </div>
      <dl className="browser-performance-stats tabular-nums">
        <div>
          <dt>交互帧率 · FPS</dt>
          <dd>{fps}</dd>
          <dd>{frames.length ? '帧间隔 P95 ' + ms(quantile(frames, .95)) : '等待交互'}</dd>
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
      <p className="browser-performance-scheduling">
        {scheduling.suspected ? '疑似限帧 · 曾多次等待约 1 秒' : scheduling.count ? '观察到帧回调延迟' : '未观察到长间隔'}
        {' · '}回调等待 ≥ 250 ms 共 {scheduling.count} 次 · 失焦 {scheduling.unfocused} 次
        {longTasksSupported && <> · 与长任务重叠 {scheduling.blocked} 次</>} · 后台暂停 {view.hiddenCount} 次
      </p>
      <h3>页面切换耗时</h3>
      <dl className="browser-performance-routes tabular-nums">
        {(Object.keys(pages) as Array<keyof typeof pages>).map(key => {
          const times = routes[key];
          const ready = view.ready[key];
          const part = latest[key];
          return (
            <div key={key}>
              <dt>{pages[key]} · {ready.length} 次</dt>
              {!part ? <dd>等待侧栏切换</dd> : <>
                <dd>内容就绪 {ms(part.ready)}{!part.focused && ' · 失焦'}</dd>
                {ready.length > 1 && <dd>就绪 P50 {ms(quantile(ready, .5))} · P95 {ms(quantile(ready, .95))}</dd>}
                <dd>请求 {part.request === null ? '—' : ms(part.request)} · 准备 {ms(part.prepare)}</dd>
                <dd>首帧回调 {part.first === null ? (part.interrupted ? '中断' : '等待中') : ms(part.first)}
                  {part.paint !== null && part.first !== null && <> · 次帧间隔 {ms(part.paint - part.first)}</>}
                  {part.first !== null && part.interrupted && ' · 次帧中断'}
                </dd>
                {part.paint !== null && <dd>双帧观测 {ms(part.ready + part.paint)}{times.length > 1 && <> · P95 {ms(quantile(times, .95))}</>}</dd>}
              </>}
            </div>
          );
        })}
      </dl>
      <h3>交互帧间隔</h3>
      <dl className="browser-performance-phases tabular-nums">
        {(Object.keys(phases) as Array<keyof typeof phases>).map(key => {
          const values = interactions[key];
          const gaps = values.filter(v => v >= 250).length;
          const slow = values.filter(v => v > 25).length;
          return <div key={key}>
            <dt>{phases[key]}</dt>
            <dd>{values.length ? 'P95 ' + ms(quantile(values, .95)) : '等待交互'}</dd>
            {values.length > 0 && <>
              <dd>超过 25 ms 占 {(100 * slow / values.length).toFixed(1)}%</dd>
              <dd>{values.length} 个间隔 · ≥ 250 ms 共 {gaps} 次</dd>
            </>}
          </div>;
        })}
      </dl>
      {(animations.open.length + animations.close.length + animations.cancelled) > 0 &&
        <p className="browser-performance-scheduling">预览动画完成回调 P95 · 展开 {animations.open.length ? ms(quantile(animations.open, .95)) : '—'} · 收起 {animations.close.length ? ms(quantile(animations.close, .95)) : '—'} · 取消 {animations.cancelled} 次</p>}
      <details className="browser-performance-detail">
        <summary>采样说明</summary>
        <p>内容就绪从点击侧栏计到列表或空状态进入 DOM。请求计到响应正文接收完毕，未单独测得时显示 —。准备为其余耗时。首帧回调从内容就绪起算。双帧观测从点击计到第二次回调，包含浏览器调度延迟，不能代表实际上屏时刻。切走或隐藏会中断观测。</p>
        <p>可见时按交互短暂采样。调度统计保留最近 30 次长等待，含首次回调等待。仅当连续可见的 30 秒内重复出现约 1 秒等待，且能排除已记录的长任务重叠时，提示疑似限帧。失焦只作标记。</p>
        <p>帧率按最近 {frames.length} 个间隔估算。超过 25 ms 的比例包含调度延迟，不能直接换算为丢帧率。预览完成从动画启动计到完成通知，取消单列。每类保留 600 个间隔，每页就绪、双帧观测和每种动画各保留 30 次。</p>
        <p>后台暂停，刷新或退出清空。长任务从登录或清空后累计。JS 堆可能由多个页面共享。</p>
      </details>
    </section>
  );
}
