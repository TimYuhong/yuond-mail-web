import { useLayoutEffect, useRef, type ReactNode, type KeyboardEvent } from 'react';
import { SlidingSegments } from './SlidingSegments';

interface ConsoleFilterProps<T extends string | number> {
  label: string;
  controls?: string;
  /** Use tab semantics only for switches that select a corresponding panel. */
  tabs?: { idPrefix: string; panelPrefix: string };
  className?: string;
  buttonClassName?: string;
  options: readonly { value: T; label: ReactNode; name?: string; controls?: string }[];
  value: T;
  onChange: (value: T) => void;
  /** A page with pending navigation can cancel it by reselecting the visible value. */
  onReselect?: (value: T) => void;
}

// Shared roving focus and selection for the console's single-choice table filters.
export function ConsoleFilter<T extends string | number>({
  label, controls, tabs, options, value, onChange, onReselect, className = '', buttonClassName = '',
}: ConsoleFilterProps<T>) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);

  // Reselecting a shortcut can return to another option. Keep keyboard
  // navigation on that option without moving focus out of search or a dialog.
  useLayoutEffect(() => {
    const group = buttons.current;
    if (group.some(button => button && button.tabIndex === -1 && button === document.activeElement)) {
      group.find(button => button?.tabIndex === 0)?.focus({ preventScroll: true });
    }
  }, [value]);

  function activate(next: T) {
    if (next === value) onReselect?.(next);
    else onChange(next);
  }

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
    if (next !== index) activate(options[next].value);
    buttons.current[next]?.focus();
  }

  return (
    <SlidingSegments
      selection={value}
      role={tabs ? 'tablist' : 'radiogroup'}
      aria-label={label}
      className={`op-seg-tabs console-segments max-w-full overflow-x-auto ${className}`}
    >
      {options.map((option, index) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => { buttons.current[index] = el; }}
            type="button"
            id={tabs ? tabs.idPrefix + option.value : undefined}
            role={tabs ? 'tab' : 'radio'}
            aria-selected={tabs ? active : undefined}
            aria-checked={tabs ? undefined : active}
            aria-controls={tabs ? tabs.panelPrefix + option.value : option.controls ?? controls}
            tabIndex={active ? 0 : -1}
            data-active={active}
            aria-label={option.name}
            className={`op-seg-tab ${buttonClassName}`}
            onClick={() => activate(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {option.label}
          </button>
        );
      })}
    </SlidingSegments>
  );
}
