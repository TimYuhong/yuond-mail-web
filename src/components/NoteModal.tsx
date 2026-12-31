import { deferDialog } from './deferDialog';
import React, { useLayoutEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useModalSubmit } from './useModalSubmit';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { Input } from '@/components/ui/input';

interface NoteModalProps {
  open: boolean;
  title: string;
  address: string;
  description?: string;
  fieldLabel?: string;
  placeholder?: string;
  initialNote?: string;
  confirmLabel?: string;
  progress?: { label: string; completed: number; total: number } | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (note: string) => Promise<void>;
}

export const NoteModal = deferDialog<NoteModalProps>(function NoteModalContent({
  onExited,
  open,
  title,
  address,
  description,
  fieldLabel = '用途备注（可选）',
  placeholder = '例如：GitHub、codex、主号绑定',
  initialNote = '',
  confirmLabel = '保存',
  progress,
  onOpenChange,
  onSubmit,
}) {
  const [note, setNote] = useState(initialNote);
  const { submitting, begin, handleOpenChange } = useModalSubmit(open, JSON.stringify([address, title]), onOpenChange);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (open) {
      setNote(initialNote);
      setError('');
    }
    // A parent refresh can publish the saved value before onSubmit resolves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, address, title]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const attempt = begin();
    if (!attempt) return;
    setError('');
    try {
      await onSubmit(note.trim());
      if (attempt.current()) onOpenChange(false);
    } catch (err) {
      if (!attempt.current()) return;
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      attempt.finish();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent onCloseAutoFocus={onExited} showCloseButton={!submitting} aria-busy={submitting} className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {description || '添加用途备注，便于后续检索与区分。'}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit}>
          <fieldset disabled={submitting} className="min-w-0 space-y-3">
          <div
            className="break-all rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs font-semibold"
            style={{
              backgroundColor: 'var(--ds-surface-soft)',
              borderColor: 'var(--ds-border-default)',
              color: 'var(--ds-text-primary)',
            }}
          >
            {address}
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="vault-note-input"
              className="text-xs font-medium"
              style={{ color: 'var(--ds-text-subtle)' }}
            >
              {fieldLabel}
            </label>
            <Input
              id="vault-note-input"
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                if (error) setError('');
              }}
              placeholder={placeholder}
              maxLength={120}
              aria-invalid={!!error}
              aria-describedby={error ? 'note-error' : undefined}
            />
          </div>

          {error ? (
            <p
              id="note-error"
              role="alert"
              className="text-xs font-medium [overflow-wrap:anywhere]"
              style={{ color: 'var(--ds-status-danger-text)' }}
            >
              {error}
            </p>
          ) : null}

          {submitting && progress && (
            <Progress className="h-[5px]" value={progress.completed} max={progress.total} aria-label={progress.label} />
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={submitting}
            >
              取消
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} aria-hidden="true" /> : null}
              {submitting ? progress ? `${progress.label} ${progress.completed} / ${progress.total}` : '正在保存…' : confirmLabel}
            </Button>
          </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
});
