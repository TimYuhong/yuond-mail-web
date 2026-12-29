import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}

export function ConsoleDetailDialog({ open, onClose, title, description, actions, children }: Props) {
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-[620px]">
        <DialogHeader>
          <DialogTitle className="text-[15px] leading-snug font-semibold [overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription className="text-xs leading-relaxed [overflow-wrap:anywhere]">
            {description}
          </DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          {actions}
          <Button type="button" size="sm" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
