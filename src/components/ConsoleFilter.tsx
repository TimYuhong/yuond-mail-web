import { useRef, type KeyboardEvent } from 'react';
import { SlidingSegments } from './SlidingSegments';

interface ConsoleFilterProps<T extends string> {
  label: string;
  controls: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}

// Shared roving focus and selection for the console's single-choice table filters.
export function ConsoleFilter<T extends string>({
  label, controls, options, value, onChange,
}: ConsoleFilterProps<T>) {
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = options.length;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': next = (index + 1) % count; break;
      case 'ArrowLeft':
      case 'ArrowUp': next = (index + count - 1) % count; break;
      case 'Home': next = 0; break;
      case 'End': next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    onChange(options[next].value);
    tabs.current[next]?.focus();
  }

  return (
    <SlidingSegments
      selection={value}
      role="radiogroup"
      aria-label={label}
      className="op-seg-tabs max-w-full overflow-x-auto"
    >
      {options.map((option, index) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => { tabs.current[index] = el; }}
            type="button"
            role="radio"
            aria-checked={active}
            aria-controls={controls}
            tabIndex={active ? 0 : -1}
            data-active={active}
            className="op-seg-tab"
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {option.label}
          </button>
        );
      })}
    </SlidingSegments>
  );
}
