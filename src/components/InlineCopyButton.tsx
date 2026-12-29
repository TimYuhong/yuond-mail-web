import { useEffect, useRef, useState, type MouseEventHandler, type ReactNode } from 'react';
import { Check, Copy } from 'lucide';
import { toast } from 'sonner';
import MorphIcon from '@/components/MorphIcon';
import { Button } from '@/components/ui/button';
import { copyText } from '../lib/format';

type InlineCopyButtonProps = {
  label: string;
  title?: string;
  text?: ReactNode;
  className?: string;
  disabled?: boolean;
  variant?: 'outline' | 'ghost' | 'default' | 'link';
  onClick?: MouseEventHandler<HTMLButtonElement>;
  onBusyChange?: (busy: boolean) => void;
} & (
  | { value: string; resolveValue?: never }
  | { value?: never; resolveValue: () => Promise<string | null> }
);

export function InlineCopyButton({
  value,
  resolveValue,
  label,
  title = label,
  text,
  className,
  disabled,
  variant = 'outline',
  onClick,
  onBusyChange,
  ...triggerProps
}: InlineCopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const sequence = useRef(0);
  const copying = useRef(false);
  const reset = useRef<number | undefined>(undefined);
  const hasText = text != null;

  // An inline resolver can change identity on every progress update.
  useEffect(() => {
    setCopied(false);
    return () => {
      sequence.current++;
      window.clearTimeout(reset.current);
    };
  }, [value]);

  async function copy() {
    if (copying.current) return;
    copying.current = true;
    const attempt = ++sequence.current;
    onBusyChange?.(true);
    try {
      const content = resolveValue ? await resolveValue() : value;
      if (attempt !== sequence.current || content === null) return;
      if (!content) {
        toast.error('没有可复制的内容');
        return;
      }
      const ok = await copyText(content);
      if (attempt !== sequence.current) return;
      window.clearTimeout(reset.current);
      setCopied(ok);
      if (!ok) {
        toast.error('复制失败，请手动复制');
        return;
      }
      reset.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      if (attempt === sequence.current) toast.error('复制失败，请手动复制');
    } finally {
      copying.current = false;
      onBusyChange?.(false);
    }
  }

  return (
    <Button
      {...triggerProps}
      type="button"
      size={hasText ? 'xs' : 'icon-xs'}
      variant={variant}
      disabled={disabled}
      className={`inline-copy shrink-0 ${hasText ? 'h-[26px] px-2 has-[>svg]:px-2' : 'size-[28px] p-0'} ${className ?? ''}`}
      aria-label={label}
      title={title}
      data-copied={copied}
      onClick={(event: React.MouseEvent<HTMLButtonElement>) => {
        onClick?.(event);
        if (!event.defaultPrevented) void copy();
      }}
    >
      <MorphIcon
        icon={copied ? Check : Copy}
        size={hasText ? 14 : 15}
        className={hasText ? 'size-3.5' : 'size-[15px]'}
      />
      {text}
      <span className="sr-only" role="status">{copied ? '已复制' : ''}</span>
    </Button>
  );
}
