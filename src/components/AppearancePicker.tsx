import { ListHoverPill } from './ListHoverPill';
import { useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronDown, Palette } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const accents = [
  { id: 'teal', label: '青绿', sample: '#00796b' },
  { id: 'coral', label: '珊瑚橙', sample: '#cc4821' },
  { id: 'amber', label: '琥珀', sample: '#a35800' },
  { id: 'forest', label: '森林', sample: '#187443' },
  { id: 'iris', label: '靛紫', sample: '#6748c8' },
  { id: 'rose', label: '莓红', sample: '#bf396d' },
  { id: 'carbon', label: '碳素黑', sample: '#111111' },
] as const;

const accentEvent = 'yuond:accent';
function subscribe(listener: () => void) {
  window.addEventListener(accentEvent, listener);
  return () => window.removeEventListener(accentEvent, listener);
}

function selectedAccent() {
  return document.documentElement.dataset.accent ?? 'teal';
}

export function useAccent() {
  return useSyncExternalStore(subscribe, selectedAccent, () => 'teal');
}

type Props = {
  collapsed: boolean;
  showName?: boolean;
};

export function AppearancePicker({ collapsed, showName }: Props) {
  const accent = useAccent();
  const [open, setOpen] = useState(false);
  const selected = useRef<HTMLButtonElement>(null);
  const current = accents.find((item) => item.id === accent) ?? accents[0];
  const label = `外观配色（当前：${current.label}）`;

  function choose(id: string) {
    document.documentElement.dataset.accent = id;
    window.dispatchEvent(new Event(accentEvent));
    setOpen(false);
    try {
      localStorage.setItem('yuond_mail_accent', id);
    } catch {
      // The selection still applies for the lifetime of this document.
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          className={`op-accent-trigger ${collapsed ? 'size-8' : '-ml-1.5 h-9 gap-1.5 px-1.5'}`}
        >
          <Palette size={16} strokeWidth={1.8} color="var(--op-accent)" aria-hidden="true" />
          {!collapsed && (
            <>
              {showName ? current.label : '外观'}
              <ChevronDown className="console-disclosure" size={12} aria-hidden="true" />
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="外观配色"
        side={collapsed ? 'right' : 'top'}
        align={collapsed ? 'end' : 'start'}
        sideOffset={8}
        className="op-accent-picker w-40 overflow-y-auto p-1"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          selected.current?.focus();
        }}
      >
        {accents.map(({ id, label, sample }, index) => (
          <button
            key={id}
            type="button"
            ref={current.id === id ? selected : undefined}
            aria-pressed={current.id === id}
            onClick={() => choose(id)}
            onKeyDown={(event) => {
              const positions: Record<string, number> = {
                ArrowDown: (index + 1) % accents.length,
                ArrowUp: (index + accents.length - 1) % accents.length,
                Home: 0,
                End: accents.length - 1,
              };
              const next = positions[event.key];
              if (next === undefined) return;
              event.preventDefault();
              event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
            }}
          >
            <span aria-hidden="true" className="size-3.5 rounded-full border border-[var(--op-border)]" style={{ backgroundColor: sample }} />
            {label}
            {current.id === id && <Check size={15} className="ml-auto" aria-hidden="true" />}
          </button>
        ))}
        <ListHoverPill selector="button" />
      </PopoverContent>
    </Popover>
  );
}
