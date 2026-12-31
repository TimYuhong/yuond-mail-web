import { useEffect, useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import { browserSamples, clearBrowserSamples, setBrowserSampling } from '../lib/browserPerformance';
import { watchVisibility } from '../lib/visibleMotion';
import { Button } from '@/components/ui/button';
import './browser-performance.css';

const pages = { aliases: '外部邮箱', vault: '自用收藏', inbox: '收件箱' };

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

  const { frames, heap, peakHeap, longTasks, longTasksSupported, routes, running } = view;
  const elapsed = frames.reduce((sum, interval) => sum + interval, 0);
  const fps = elapsed ? (1000 * frames.length / elapsed).toFixed(1) : '—';
  return (
    <section aria-label="浏览器性能" ref={ref} className="op-card browser-performance">
      <div className="browser-performance-title">
        <h2><Activity aria-hidden="true" size={16} />浏览器性能</h2>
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
      <h3>页面切换耗时</h3>
      <dl className="browser-performance-routes tabular-nums">
        {(Object.keys(pages) as Array<keyof typeof pages>).map(key => {
          const times = routes[key];
          return (
            <div key={key}>
              <dt>{pages[key]} · {times.length} 次</dt>
              <dd>{times.length ? '最近 ' + ms(times[times.length - 1]) : '等待侧栏切换'}</dd>
              {times.length > 1 && <dd>P50 {ms(quantile(times, .5))} · P95 {ms(quantile(times, .95))}</dd>}
            </div>
          );
        })}
      </dl>
      <p>前台交互后采样 1 秒，帧率按最近 {frames.length} 个动画帧间隔估算，最多保留 600 个。长任务从本次登录或清空后累计。JS 堆可能由多个页面共享。</p>
      <p>从侧栏点击到列表或空状态出现后的下一帧，含请求等待，每页保留最近 30 次。切至后台自动暂停，刷新或退出后清空。</p>
    </section>
  );
}
