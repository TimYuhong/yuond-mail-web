import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface Props {
  label: string;
  busy: boolean;
  onClick: () => void;
  disabled?: boolean;
  variant?: 'ghost' | 'outline';
  size?: 'xs' | 'sm';
  className?: string;
}

// Keep the page's refresh policy (some allow refreshing during a background poll).
export function ConsoleRefresh({
  label, busy, onClick, disabled = busy, variant = 'outline', size = 'xs',
  className = 'h-[30px] rounded-[7px] px-2.5 text-[12px]',
}: Props) {
  return (
    <Button type="button" variant={variant} size={size} className={className}
      onClick={onClick} disabled={disabled} aria-label={label} aria-busy={busy}>
      <RefreshCw className={busy ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'} strokeWidth={1.7} aria-hidden="true" />
      <span className="hidden sm:inline">刷新</span>
    </Button>
  );
}
