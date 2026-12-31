import { deferDialog } from './deferDialog';
import { useLayoutEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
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

export const ConfirmDialog = deferDialog<ConfirmDialogProps>(function ConfirmDialogContent({
  onExited,
  open,
  title,
  description,
  confirmLabel = '确认',
  destructive = false,
  loading = false,
  onOpenChange,
  onConfirm,
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const pending = useRef<symbol | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const busy = loading || confirming;

  // Batch actions can close the dialog themselves before their promise settles.
  useLayoutEffect(() => {
    if (!open) setConfirming(false);
    else setError('');
    return () => {
      pending.current = null;
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open && error && !busy) cancelRef.current?.focus({ preventScroll: true });
  }, [open, error, busy]);

  const handleOpenChange = (next: boolean) => {
    if (!next && (busy || pending.current)) return;
    onOpenChange(next);
  };

  const handleConfirm = async () => {
    if (!open || busy || pending.current) return;
    const attempt = Symbol();
    pending.current = attempt;
    setError('');
    setConfirming(true);
    try {
      await onConfirm();
    } catch (err) {
      if (pending.current === attempt) {
        setError(err instanceof Error && err.message ? err.message : '操作失败，请稍后重试');
      }
    } finally {
      if (pending.current === attempt) {
        pending.current = null;
        setConfirming(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent onCloseAutoFocus={onExited}
        className="sm:max-w-[420px]"
        showCloseButton={!busy}
        aria-busy={busy}
        onOpenAutoFocus={
          destructive
            ? (event: Event) => {
                event.preventDefault();
                cancelRef.current?.focus();
              }
            : undefined
        }
      >
        <DialogHeader>
          <DialogTitle className="tabular-nums [overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription className="whitespace-pre-line tabular-nums [overflow-wrap:anywhere]">
            {description}
          </DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="text-xs font-medium text-[var(--ds-status-danger-text)]">{error}</p>}
        <DialogFooter>
          <Button
            ref={cancelRef}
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
            {busy ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} aria-hidden="true" /> : null}
            {busy ? '正在处理…' : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
