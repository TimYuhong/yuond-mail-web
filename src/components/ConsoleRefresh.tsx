import { RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface Props {
  label: string;
  text?: string;
  busy: boolean;
  onClick: () => void;
  disabled?: boolean;
  variant?: 'ghost' | 'outline';
  size?: 'xs' | 'sm';
  className?: string;
}

// Keep the page's refresh policy (some allow refreshing during a background poll).
export function ConsoleRefresh({
  label, text, busy, onClick, disabled = busy, variant = 'outline', size = 'xs',
  className = 'px-2.5', ...triggerProps
}: Props) {
  return (
    <Button {...triggerProps} type="button" variant={variant} size={size}
      className={`${text ? '' : 'max-sm:w-[var(--console-action-height)] max-sm:px-0'} ${className}`}
      onClick={onClick} disabled={disabled} aria-label={label} aria-busy={busy}>
      <RefreshCw className={busy ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} strokeWidth={1.7} aria-hidden="true" />
      <span className={text ? undefined : 'hidden sm:inline'}>{text ?? '刷新'}</span>
    </Button>
  );
}

export function ConsoleReset({ label, onClick }: Pick<Props, 'label' | 'onClick'>) {
  return (
    <Button type="button" variant="ghost" size="xs" onClick={onClick} aria-label={label}
      className="px-2 text-[var(--op-text-2)] hover:text-[var(--op-text-1)]">
      <RotateCcw className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
      <span className="hidden md:inline">{label}</span>
    </Button>
  );
}
