import { useState } from 'react';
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

function exportTheme() {
  const style = getComputedStyle(document.documentElement);
  const colors = Object.fromEntries(Object.keys(tokens).map(key => [key, style.getPropertyValue(key).trim()]));
  const file = new Blob([JSON.stringify({ colors }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = 'yuond-theme.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function DesignPreferences() {
  const [open, setOpen] = useState(false);
  const quiet = useQuietMotion();
  return (
    <div className="console-settings-panel flex flex-wrap items-center justify-between gap-3 pt-4">
      <label className="console-topbar-switch">
        <Switch checked={quiet} onCheckedChange={setQuietMotion} aria-label="减少动效" />
        减少动效{!quiet && '（跟随系统）'}
      </label>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>界面配色</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[430px]">
          <DialogHeader>
            <DialogTitle>界面配色</DialogTitle>
            <DialogDescription>当前主题使用的颜色变量，导出内容仅包含色值。</DialogDescription>
          </DialogHeader>
          <div className="console-kv-list">
            {Object.entries(tokens).map(([key, label]) => (
              <div key={key} className="console-kv-row">
                <span className="console-kv-key flex items-center gap-2">
                  <span aria-hidden="true" className="size-3.5 rounded-full border border-[var(--op-border)]"
                    style={{ backgroundColor: `var(${key})` }} />
                  {label}
                </span>
                <code className="console-kv-val console-mono">{key}</code>
              </div>
            ))}
          </div>
          <DialogFooter><Button onClick={exportTheme}>导出 JSON</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
