import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide';
import { toast } from 'sonner';
import MorphIcon from '@/components/MorphIcon';
import { Button } from '@/components/ui/button';
import { copyText } from '../lib/format';

interface InlineCopyButtonProps {
  value: string;
  label: string;
  className?: string;
}

export function InlineCopyButton({ value, label, className }: InlineCopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const sequence = useRef(0);
  const reset = useRef<number | undefined>(undefined);

  useEffect(() => {
    setCopied(false);
    return () => {
      sequence.current++;
      window.clearTimeout(reset.current);
    };
  }, [value]);

  async function copy() {
    const attempt = ++sequence.current;
    window.clearTimeout(reset.current);
    const ok = await copyText(value);
    if (attempt !== sequence.current) return;
    setCopied(ok);
    if (!ok) {
      toast.error('复制失败，请手动复制');
      return;
    }
    reset.current = window.setTimeout(() => setCopied(false), 1500);
  }

  return (
    <Button
      type="button"
      size="icon-xs"
      variant="outline"
      className={`inline-copy size-[28px] shrink-0 p-0 ${className ?? ''}`}
      aria-label={label}
      title={label}
      data-copied={copied}
      onClick={copy}
    >
      <MorphIcon icon={copied ? Check : Copy} size={15} className="size-[15px]" />
      <span className="sr-only" role="status">{copied ? '已复制' : ''}</span>
    </Button>
  );
}
