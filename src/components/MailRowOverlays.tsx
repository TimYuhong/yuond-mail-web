import { cloneElement, startTransition, useCallback, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

// Keep real buttons in the tab order and let the browser handle nested scrollports.
const pending = new Map<Element, () => void>();
let observer: IntersectionObserver | undefined;

function observeButton(button: HTMLButtonElement, mount: () => void) {
  observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      // Adding a Radix wrapper replaces the button. Never interrupt a press or focus.
      if (target.matches(':active, :focus, [aria-expanded="true"]')) continue;
      pending.get(target)?.();
    }
  }, { rootMargin: '160px 0px' });
  pending.set(button, mount);
  observer.observe(button);
  return () => {
    observer?.unobserve(button);
    pending.delete(button);
    if (!pending.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

export function MailRowTooltip({ children }: {
  children: [ReactElement<ComponentProps<typeof Button>>, ReactElement];
}) {
  const [ready, setReady] = useState(() => typeof IntersectionObserver === 'undefined');
  const observe = useCallback((button: HTMLButtonElement | null) => {
    if (button) return observeButton(button, () => startTransition(() => setReady(true)));
  }, []);
  const [button, content] = children;
  if (!ready) return cloneElement(button, { ref: observe });
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      {content}
    </Tooltip>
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

  // Match the trigger's first activation, then retain Radix for focus restoration and reopening.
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
  const trigger = <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>;
  return (
    <DropdownMenu defaultOpen onOpenChange={onOpenChange}>
      {tooltip ? (
        <Tooltip>
          <TooltipTrigger asChild>{trigger}</TooltipTrigger>
          <TooltipContent sideOffset={6}>{tooltip}</TooltipContent>
        </Tooltip>
      ) : trigger}
      <DropdownMenuContent align="end" className={account ? "w-44" : "w-64 max-w-[calc(100vw-24px)]"}>
        {children()}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
