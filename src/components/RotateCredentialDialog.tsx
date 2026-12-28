import { useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

export interface RotationTarget {
  id: number;
  address: string;
  mode: 'key' | 'credentials';
}

interface Props {
  target: RotationTarget;
  onClose: () => void;
  onRotated: () => void;
}

export function RotateCredentialDialog({ target, onClose, onRotated }: Props) {
  const cancel = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const scope = target.mode === 'key' ? ' API Key' : '整套凭证';

  const rotate = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await api.rotateAliasCredential(target.id, target.mode);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '轮换失败');
      pending.current = false;
      setBusy(false);
      window.setTimeout(() => cancel.current?.focus(), 0);
      return;
    }
    toast.success(`已轮换${scope}`);
    onClose();
    onRotated();
  };

  return (
    <Dialog open onOpenChange={(open: boolean) => { if (!open && !pending.current) onClose(); }}>
      <DialogContent
        className="sm:max-w-[420px]"
        showCloseButton={!busy}
        aria-busy={busy}
        onOpenAutoFocus={(event: Event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>轮换{scope}？</DialogTitle>
          <DialogDescription>
            <strong
              className="mb-2 block break-all font-semibold"
              style={{ color: 'var(--ds-text-primary)' }}
            >
              {target.address}
            </strong>
            {target.mode === 'key'
              ? '仅轮换此邮箱 API Key；旧凭证可能失效并导致依赖服务中断，请准备更新配置。'
              : '将轮换此邮箱整套凭证；旧凭证可能失效并导致依赖服务中断，请准备更新配置。'}
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p
            role="alert"
            className="text-xs font-medium [overflow-wrap:anywhere]"
            style={{ color: 'var(--ds-status-danger-text)' }}
          >
            {error.replace(/[。.]$/, '')}。请核对凭证状态后再重试。
          </p>
        ) : null}
        <DialogFooter>
          <Button
            ref={cancel}
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => { if (!pending.current) onClose(); }}
          >
            取消
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={rotate}>
            {busy ? <Loader2 className="size-4 animate-spin" strokeWidth={1.7} aria-hidden="true" /> : null}
            {busy ? '轮换中…' : `轮换${scope}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
