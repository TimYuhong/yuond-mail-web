import { useLayoutEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = '确认',
  destructive = false,
  loading = false,
  onOpenChange,
  onConfirm,
}: ConfirmDialogProps) {
  const pending = useRef<symbol | null>(null);
  const [confirming, setConfirming] = useState(false);
  const busy = loading || confirming;

  // Batch actions can close the dialog themselves before their promise settles.
  useLayoutEffect(() => {
    if (!open) setConfirming(false);
    return () => {
      pending.current = null;
    };
  }, [open]);

  const handleOpenChange = (next: boolean) => {
    if (!next && (busy || pending.current)) return;
    onOpenChange(next);
  };

  const handleConfirm = async () => {
    if (!open || busy || pending.current) return;
    const attempt = Symbol();
    pending.current = attempt;
    setConfirming(true);
    try {
      await onConfirm();
    } catch (err) {
      if (pending.current === attempt) toast.error(err instanceof Error ? err.message : '操作失败');
    } finally {
      if (pending.current === attempt) {
        pending.current = null;
        setConfirming(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[420px]" showCloseButton={!busy} aria-busy={busy}>
        <DialogHeader>
          <DialogTitle className="tabular-nums">{title}</DialogTitle>
          <DialogDescription className="whitespace-pre-line tabular-nums">
            {description}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => handleOpenChange(false)}
            disabled={busy}
          >
            取消
          </Button>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            onClick={handleConfirm}
            disabled={busy}
          >
            {busy ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} /> : null}
            {busy ? '正在处理…' : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
