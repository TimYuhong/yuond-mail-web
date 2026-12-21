import React, { useEffect, useState } from 'react';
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
import { Input } from '@/components/ui/input';

interface NoteModalProps {
  open: boolean;
  title: string;
  address: string;
  description?: string;
  initialNote?: string;
  confirmLabel?: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (note: string) => Promise<void>;
}

export function NoteModal({
  open,
  title,
  address,
  description,
  initialNote = '',
  confirmLabel = '保存',
  onOpenChange,
  onSubmit,
}: NoteModalProps) {
  const [note, setNote] = useState(initialNote);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setNote(initialNote);
      setError('');
      setSubmitting(false);
    }
  }, [open, initialNote]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      await onSubmit(note.trim());
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {description || '备注可用于自用收藏的用途分类（如 codex、GitHub）。'}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div
            className="truncate rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs font-semibold"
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
              用途备注（可选）
            </label>
            <Input
              id="vault-note-input"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：GitHub、codex、主号绑定"
              maxLength={120}
              autoFocus
            />
          </div>

          {error ? (
            <p role="alert" className="text-xs font-medium" style={{ color: 'var(--ds-status-danger-text)' }}>
              {error}
            </p>
          ) : null}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              取消
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} /> : null}
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
