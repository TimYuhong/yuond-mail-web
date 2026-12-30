import { ListHoverPill } from '@/components/ListHoverPill';
import { useState } from 'react';
import { ConsoleFilter } from './ConsoleFilter';
import { writePreference } from '../lib/preferenceStorage.js';
import { AppearancePicker } from './AppearancePicker';
import { InlineCopyButton } from './InlineCopyButton';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { setQuietMotion, useQuietMotion } from '../lib/quietMotion';

const tokens = {
  '--op-sheet': '面板',
  '--op-text-1': '主文字',
  '--op-text-3': '辅助文字',
  '--op-action': '主要操作',
  '--op-accent': '强调色',
  '--op-tint': '选中背景',
  '--op-status-ok-text': '正常',
  '--op-status-warn-text': '待核对',
  '--op-status-err-text': '错误',
};

function readColors() {
  const style = getComputedStyle(document.documentElement);
  return Object.fromEntries(Object.keys(tokens).map(key => [key, style.getPropertyValue(key).trim()]));
}

function exportTheme(colors: Record<string, string>) {
  const file = new Blob([JSON.stringify({ colors }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = 'yuond-theme.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function DesignPreferences() {
  const [colors, setColors] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(false);
  const quiet = useQuietMotion();
  const [density, setDensity] = useState<'comfortable' | 'compact'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.listDensity === 'compact' ? 'compact' : 'comfortable'
  );
  return (
    <div className="console-settings-panel console-kv-list pt-2">
      <ListHoverPill selector=".console-kv-row" />
      <div className="console-kv-row">
        <span className="console-kv-key">外观高亮</span>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <AppearancePicker collapsed={false} showName />
          <Button variant="outline" size="xs" onClick={() => { setColors(readColors()); setOpen(true); }}>界面配色</Button>
        </div>
      </div>
      <div className="console-kv-row">
        <span className="console-kv-key">列表密度</span>
        <ConsoleFilter<'comfortable' | 'compact'> label="列表密度" value={density}
          options={[{ value: 'comfortable', label: '舒适' }, { value: 'compact', label: '紧凑' }]}
          onChange={value => {
            document.documentElement.dataset.listDensity = value;
            writePreference('yuond:list-density', value);
            setDensity(value);
          }} />
      </div>
      <label className="console-kv-row cursor-pointer">
        <span className="console-kv-key">减少动效</span>
        <span className="flex items-center gap-2 text-xs text-[var(--op-text-3)]">
          {quiet ? '已开启' : '跟随系统'}
          <Switch checked={quiet} onCheckedChange={setQuietMotion} aria-label="减少动效" />
        </span>
      </label>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[450px]">
          <DialogHeader>
            <DialogTitle>界面配色</DialogTitle>
            <DialogDescription>点击复制当前色值，导出的 JSON 仅包含颜色变量和色值。</DialogDescription>
          </DialogHeader>
          <div className="console-kv-list">
            <ListHoverPill selector=".console-kv-row" />
            {Object.entries(tokens).map(([key, label]) => (
              <div key={key} className="console-kv-row">
                <span className="console-kv-key flex items-center gap-2">
                  <span aria-hidden="true" className="size-3.5 rounded-full border border-[var(--op-border)]"
                    style={{ backgroundColor: `var(${key})` }} />
                  {label}
                </span>
                <div className="flex min-w-0 items-center gap-1">
                  <div className="console-kv-val console-mono">
                    <code>{colors[key]}</code>
                    <div className="text-[11px] text-[var(--op-text-3)]">{key}</div>
                  </div>
                  <InlineCopyButton label={`复制${label}色值`} variant="ghost"
                    value={colors[key]} />
                </div>
              </div>
            ))}
          </div>
          <DialogFooter><Button onClick={() => exportTheme(colors)}>导出 JSON</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
