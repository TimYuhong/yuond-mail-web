import { useRef } from 'react';
import { Search, X } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

interface Props {
  id?: string;
  className?: string;
  onSubmit?: () => void;
  type?: 'text' | 'search';
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  maxLength?: number;
}

// The page owns URL updates and debouncing. Enter can flush a pending search.
export function ConsoleSearch({ id, type, className = '', onSubmit, label, placeholder, value, onChange, onClear, maxLength }: Props) {
  const input = useRef<HTMLInputElement>(null);
  function clear() {
    onClear();
    input.current?.focus();
  }
  return (
    <form role="search" aria-label={label} className={`console-search relative flex min-w-0 items-center ${className}`}
      onSubmit={event => { event.preventDefault(); onSubmit?.(); }}>
      <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 size-3.5 text-[var(--op-text-3)]" strokeWidth={1.7} />
      <Input
        id={id}
        type={type}
        ref={input}
        autoComplete="off"
        spellCheck={false}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !value || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          clear();
        }}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        maxLength={maxLength}
        placeholder={placeholder}
        aria-label={label}
        className={`console-toolbar-input pl-8 ${value ? 'pr-8' : 'pr-2.5'}`}
      />
      {value && (
        <Button type="button" variant="ghost" size="icon-xs" className="absolute right-1"
          onClick={clear} aria-label="清空搜索">
          <X className="size-3.5" strokeWidth={1.7} />
        </Button>
      )}
    </form>
  );
}
