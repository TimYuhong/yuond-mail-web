import { useRef } from 'react';
import { Search, X } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

interface Props {
  id?: string;
  type?: "text" | "search";
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  maxLength?: number;
}

// The parent owns URL updates, debouncing and form submission.
export function ConsoleSearch({ id, type, label, placeholder, value, onChange, onClear, maxLength }: Props) {
  const input = useRef<HTMLInputElement>(null);
  function clear() {
    onClear();
    input.current?.focus();
  }
  return (
    <>
      <Search aria-hidden="true" className="mail-search-icon pointer-events-none absolute left-2.5 size-3.5 text-[var(--op-text-3)]" strokeWidth={1.7} />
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
        className="mail-search-input console-toolbar-input pl-8 pr-8"
      />
      {value && (
        <Button type="button" variant="ghost" size="icon-xs" className="mail-search-clear absolute right-1"
          onClick={clear} aria-label="清空搜索">
          <X className="size-3.5" strokeWidth={1.7} />
        </Button>
      )}
    </>
  );
}
