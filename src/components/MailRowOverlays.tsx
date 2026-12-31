import { cloneElement, useEffect, useId, useImperativeHandle, useRef, useState, type Ref, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

// Radix measures the original button. Never swap a focused or pressed button
// for a newly wrapped copy when a tooltip starts or ends.
function RowAnchor({ target, ref }: { target: HTMLButtonElement; ref?: Ref<HTMLButtonElement> }) {
  useImperativeHandle(ref, () => target, [target]);
  return null;
}

export function MailRowTooltip({ children }: {
  children: [ReactElement<ComponentProps<typeof Button>>, ReactElement<{ id?: string }>];
}) {
  const [button, content] = children;
  const [target, setTarget] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  // Release the Radix providers and anchor after the exit motion, even
  // with reduced motion (where no animationend event will be emitted).
  useEffect(() => {
    if (!target || open) return;
    const release = window.setTimeout(() => setTarget(null), 200);
    return () => window.clearTimeout(release);
  }, [target, open]);
  const show = (element: HTMLButtonElement) => {
    cancel();
    setTarget(element);
    setOpen(true);
  };
  const hide = () => {
    cancel();
    setOpen(false);
  };
  const props = button.props;
  return (
    <>
      {cloneElement(button, {
        'aria-describedby': open ? [props['aria-describedby'], id].filter(Boolean).join(' ') : props['aria-describedby'],
        onPointerEnter(event) {
          props.onPointerEnter?.(event);
          if (event.pointerType === 'touch' || event.buttons || event.defaultPrevented) return;
          const element = event.currentTarget;
          cancel();
          timer.current = window.setTimeout(() => {
            if (element.matches(':hover:not(:disabled)')) show(element);
          }, 200);
        },
        onPointerLeave(event) {
          props.onPointerLeave?.(event);
          cancel();
          // Radix tracks movement between the button and the floating content.
          // A single jump off the button may have no subsequent pointermove.
          if (open) timer.current = window.setTimeout(() => {
            if (!document.getElementById(id)?.matches(':hover')) hide();
          }, 200);
        },
        onFocus(event) {
          props.onFocus?.(event);
          if (!event.defaultPrevented && event.currentTarget.matches(':focus-visible')) show(event.currentTarget);
        },
        onPointerDown(event) { hide(); props.onPointerDown?.(event); },
        onClick(event) { hide(); props.onClick?.(event); },
        onBlur(event) { hide(); props.onBlur?.(event); },
      })}
      {target && (
        <Tooltip open={open} onOpenChange={setOpen}>
          <TooltipTrigger asChild><RowAnchor target={target} /></TooltipTrigger>
          {cloneElement(content, { id })}
        </Tooltip>
      )}
    </>
  );
}

export function MailRowMenu({ id, label, children, variant = 'alias', tooltip, onOpenChange }: {
  id: number;
  label: string;
  variant?: 'account' | 'alias' | 'detail';
  tooltip?: string;
  onOpenChange?: (open: boolean) => void;
  children: () => ReactNode;
}) {
  const [mounted, setMounted] = useState(false);
  const account = variant === 'account';
  const detail = variant === 'detail';
  const button = (
    <Button
      type="button"
      variant="ghost"
      size={account ? "icon-sm" : "icon-xs"}
      className={account ? "account-list-btn" : detail ? "size-9 sm:size-[26px]" : "size-[26px]"}
      id={account ? `account-more-${id}` : `alias-more-${id}`}
      aria-label={label}
    >
      <MoreHorizontal className={account ? "size-4" : "size-3.5"} strokeWidth={1.7} />
    </Button>
  );

  // Match the trigger's first activation without mounting a Radix tree for every row.
  if (!mounted) {
    const trigger = cloneElement<ComponentProps<typeof Button>>(button, {
      'aria-haspopup': 'menu',
      'aria-expanded': false,
      onPointerDown: (event) => {
        if (event.button !== 0 || event.ctrlKey) return;
        event.preventDefault();
        setMounted(true);
      },
      onKeyDown: (event) => {
        if (!['Enter', ' ', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        setMounted(true);
      },
      onClick: () => setMounted(true),
    });
    return tooltip ? (
      <MailRowTooltip>
        {trigger}
        <TooltipContent sideOffset={6}>{tooltip}</TooltipContent>
      </MailRowTooltip>
    ) : trigger;
  }
  // Let Radix finish its exit animation and return focus first. If the
  // trigger regained focus or a new dialog owns it, keep the same node for
  // focus restoration. A quick reopen must keep its new Radix session.
  const retire = () => {
    queueMicrotask(() => {
      const node = document.getElementById(button.props.id);
      if (node?.getAttribute('aria-expanded') !== 'false' || node === document.activeElement ||
          node.closest('[inert], [aria-hidden="true"]') || document.activeElement?.closest('[role="dialog"]')) return;
      setMounted(false);
    });
  };
  const trigger = (
    <DropdownMenuTrigger asChild>
      {cloneElement<ComponentProps<typeof Button>>(button, { onBlur: retire })}
    </DropdownMenuTrigger>
  );
  return (
    <DropdownMenu defaultOpen onOpenChange={onOpenChange}>
      {tooltip ? (
        <Tooltip>
          <TooltipTrigger asChild>{trigger}</TooltipTrigger>
          <TooltipContent sideOffset={6}>{tooltip}</TooltipContent>
        </Tooltip>
      ) : trigger}
      <DropdownMenuContent align="end" className={account ? "w-44" : "w-64 max-w-[calc(100vw-24px)]"}
        onCloseAutoFocus={retire}>
        <MenuItems>{children}</MenuItems>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Don't build a closed menu's body during a live mailbox update.
function MenuItems({ children }: { children: () => ReactNode }) {
  return children();
}
