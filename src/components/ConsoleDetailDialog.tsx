import { deferDialog } from './deferDialog';
import { memo, type ReactNode } from 'react';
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

// The page clears its selection immediately. Keep the last rendered details only
// until Radix unmounts this portal so the panel doesn't collapse during exit.
const Details = memo(function Details({ title, description, actions, children, onClose }: Props) {
  return (
    <>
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
    </>
  );
}, (_, next) => !next.open);

export const ConsoleDetailDialog = deferDialog<Props>(function ConsoleDetailDialogContent(props) {
  return (
    <Dialog open={props.open} onOpenChange={next => { if (!next) props.onClose(); }}>
      <DialogContent onCloseAutoFocus={props.onExited}
        className="sm:max-w-[620px]"
        onOpenAutoFocus={(event: Event) => {
          // The JSON block or a footer action can be the first tab stop, far below the title.
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus({ preventScroll: true });
        }}
      >
        <Details {...props} />
      </DialogContent>
    </Dialog>
  );
});
