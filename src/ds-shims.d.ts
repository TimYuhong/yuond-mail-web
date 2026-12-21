declare module '@/components/ui/*' {
  import type * as React from 'react';
  export const Button: React.ComponentType<
    React.ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
      size?: 'default' | 'xs' | 'sm' | 'lg' | 'icon' | 'icon-xs' | 'icon-sm' | 'icon-lg';
      asChild?: boolean;
    }
  >;
  export const buttonVariants: (props?: {
    variant?: string;
    size?: string;
    className?: string;
  }) => string;
  export const Card: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardTitle: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardDescription: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardAction: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardContent: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardFooter: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const Input: React.ComponentType<React.InputHTMLAttributes<HTMLInputElement>>;
  export const Checkbox: React.ComponentType<
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
      checked?: boolean | 'indeterminate';
      defaultChecked?: boolean | 'indeterminate';
      onCheckedChange?: (checked: boolean | 'indeterminate') => void;
    }
  >;
  export const Switch: React.ComponentType<
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
      checked?: boolean;
      defaultChecked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      size?: 'sm' | 'default';
    }
  >;
  export const Dialog: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }>;
  export const DialogTrigger: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const DialogPortal: React.ComponentType<{ children?: React.ReactNode }>;
  export const DialogClose: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const DialogOverlay: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const DialogContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { showCloseButton?: boolean }
  >;
  export const DialogHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const DialogFooter: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { showCloseButton?: boolean }
  >;
  export const DialogTitle: React.ComponentType<React.HTMLAttributes<HTMLHeadingElement>>;
  export const DialogDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
  export const DropdownMenu: React.ComponentType<{
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }>;
  export const DropdownMenuTrigger: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const DropdownMenuContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      align?: 'start' | 'center' | 'end';
      sideOffset?: number;
    }
  >;
  export const DropdownMenuItem: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      variant?: 'default' | 'destructive';
      disabled?: boolean;
      inset?: boolean;
    }
  >;
  export const DropdownMenuCheckboxItem: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      checked?: boolean | 'indeterminate';
      onCheckedChange?: (checked: boolean) => void;
      disabled?: boolean;
    }
  >;
  export const DropdownMenuLabel: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { inset?: boolean }
  >;
  export const DropdownMenuSeparator: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const Popover: React.ComponentType<{
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }>;
  export const PopoverTrigger: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const PopoverContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      align?: 'start' | 'center' | 'end';
      sideOffset?: number;
    }
  >;
  export const PopoverHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const PopoverTitle: React.ComponentType<React.HTMLAttributes<HTMLHeadingElement>>;
  export const PopoverDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
  export const PopoverAnchor: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const Tooltip: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }>;
  export const TooltipProvider: React.ComponentType<{
    delayDuration?: number;
    children?: React.ReactNode;
  }>;
  export const TooltipTrigger: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const TooltipContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      side?: 'top' | 'right' | 'bottom' | 'left';
      sideOffset?: number;
    }
  >;
  export const Sheet: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }>;
  export const SheetTrigger: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const SheetClose: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const SheetContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      side?: 'top' | 'right' | 'bottom' | 'left';
      showCloseButton?: boolean;
    }
  >;
  export const SheetHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const SheetFooter: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const SheetTitle: React.ComponentType<React.HTMLAttributes<HTMLHeadingElement>>;
  export const SheetDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
  export const Table: React.ComponentType<React.TableHTMLAttributes<HTMLTableElement>>;
  export const TableHeader: React.ComponentType<React.HTMLAttributes<HTMLTableSectionElement>>;
  export const TableBody: React.ComponentType<React.HTMLAttributes<HTMLTableSectionElement>>;
  export const TableFooter: React.ComponentType<React.HTMLAttributes<HTMLTableSectionElement>>;
  export const TableHead: React.ComponentType<React.ThHTMLAttributes<HTMLTableCellElement>>;
  export const TableRow: React.ComponentType<React.HTMLAttributes<HTMLTableRowElement>>;
  export const TableCell: React.ComponentType<React.TdHTMLAttributes<HTMLTableCellElement>>;
  export const TableCaption: React.ComponentType<React.HTMLAttributes<HTMLElement>>;
  export const Tabs: React.ComponentType<{
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string) => void;
    orientation?: 'horizontal' | 'vertical';
    className?: string;
    children?: React.ReactNode;
  }>;
  export const TabsList: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { variant?: 'default' | 'line' }
  >;
  export const TabsTrigger: React.ComponentType<
    React.ButtonHTMLAttributes<HTMLButtonElement> & { value: string }
  >;
  export const TabsContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { value: string }
  >;
  export const ScrollArea: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const ScrollBar: React.ComponentType<{
    orientation?: 'vertical' | 'horizontal';
    className?: string;
  }>;
  export const Skeleton: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const Progress: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { value?: number | null; max?: number }
  >;
  export const Toaster: React.ComponentType<{
    position?:
      | 'top-left'
      | 'top-center'
      | 'top-right'
      | 'bottom-left'
      | 'bottom-center'
      | 'bottom-right';
    richColors?: boolean;
  }>;
  export const BlurFade: React.ComponentType<{
    children?: React.ReactNode;
    className?: string;
    duration?: number;
    delay?: number;
    offset?: number;
    blur?: string;
    direction?: 'up' | 'down' | 'left' | 'right';
    inView?: boolean;
  }>;
  export const BorderBeam: React.ComponentType<{
    className?: string;
    size?: number;
    delay?: number;
    duration?: number;
    colorFrom?: string;
    colorTo?: string;
    reverse?: boolean;
    initialOffset?: number;
    borderWidth?: number;
  }>;
  export const AnimatedThemeToggler: React.ComponentType<
    React.ButtonHTMLAttributes<HTMLButtonElement> & {
      duration?: number;
      variant?: 'circle' | 'square' | 'triangle' | 'diamond' | 'hexagon' | 'rectangle' | 'star';
      fromCenter?: boolean;
      theme?: 'light' | 'dark' | string;
      onThemeChange?: (next: 'light' | 'dark') => void;
    }
  >;
  export const NumberTicker: React.ComponentType<{
    value: number;
    decimalPlaces?: number;
    className?: string;
  }>;
  export const MagicCard: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const AnimatedList: React.ComponentType<{
    children?: React.ReactNode;
    className?: string;
    delay?: number;
  }>;
}

declare module '@/components/JellyRadio' {
  import type * as React from 'react';
  export interface JellyRadioItem {
    value: string | number;
    label: React.ReactNode;
    icon?: React.ReactNode;
    disabled?: boolean;
    ariaLabel?: string;
    ariaControls?: string;
  }
  const JellyRadio: React.ComponentType<{
    items: Array<string | JellyRadioItem>;
    value?: string | number;
    defaultValue?: string | number;
    onChange?: (value: string | number, index: number) => void;
    size?: 'sm' | 'md' | 'lg';
    compact?: boolean;
    disabled?: boolean;
    ariaLabel?: string;
    className?: string;
  }>;
  export default JellyRadio;
}

declare module '@/components/MorphIcon' {
  import type * as React from 'react';
  const MorphIcon: React.ComponentType<{
    icon: any;
    size?: number;
    strokeWidth?: number;
    spring?: string;
    className?: string;
  }>;
  export default MorphIcon;
}

declare module '@/lib/usePrefersReducedMotion' {
  export default function usePrefersReducedMotion(): boolean;
}

declare module '@/design-system/patterns' {
  import type * as React from 'react';
  export type PatternTone = 'coral' | 'teal' | 'blue' | 'gold' | 'neutral';

  export const StatKpiCard: React.ComponentType<{
    icon?: React.ReactNode;
    tone?: PatternTone;
    value: number | string;
    prefix?: string;
    suffix?: string;
    decimalPlaces?: number;
    animated?: boolean;
    label: string;
    period?: string;
    trend?: { text: string; direction?: 'up' | 'down' | 'flat' };
    spotlight?: boolean;
    onClick?: () => void;
    className?: string;
  }>;

  export const SectionCardHeading: React.ComponentType<{
    title: string;
    subtitle?: string;
    badge?: string;
    menuLabel?: string;
    actions?: Array<{
      id: string;
      label: string;
      onSelect?: () => void;
      separatorBefore?: boolean;
    }>;
    rightSlot?: React.ReactNode;
    className?: string;
  }>;

  export const MetricListRow: React.ComponentType<{
    icon?: React.ReactNode;
    leading?: React.ReactNode;
    tone?: PatternTone;
    title: string;
    subtitle?: string;
    secondaryValue?: string;
    value?: string;
    badge?: string;
    density?: 'compact' | 'comfortable';
    onClick?: () => void;
    className?: string;
  }>;

  export const NotificationPopover: React.ComponentType<{
    items: Array<{
      id: string | number;
      title: string;
      description: string;
      time: string;
      color?: string;
      [key: string]: any;
    }>;
    heading?: string;
    triggerLabel?: string;
    useAnimatedList?: boolean;
    onItemSelect?: (item: any) => void;
    onToggleAll?: (action: 'read-all' | 'unread-all') => void;
  }>;

  export const CommandCombobox: React.ComponentType<{
    groups: Array<{
      heading: string;
      items: Array<{ id: string; label: string; meta?: string }>;
    }>;
    placeholder?: string;
    emptyText?: string;
    shortcutHint?: string;
    enableShortcut?: boolean;
    onSelect?: (item: { id: string; label: string; meta?: string }) => void;
    ariaLabel?: string;
    className?: string;
  }>;

  export const SearchableSelect: React.ComponentType<{
    options: Array<{ value: string; label: string }>;
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string, option: { value: string; label: string }) => void;
    label?: string;
    placeholder?: string;
    emptyText?: string;
    toggleLabel?: string;
    disabled?: boolean;
    className?: string;
  }>;

  export const FloatingSidebar: React.ComponentType<{
    groups: Array<{
      label: string;
      items: Array<{ id: string; label: string; icon?: React.ComponentType<any>; badge?: string }>;
    }>;
    activeId?: string;
    onSelect?: (id: string) => void;
    collapsed?: boolean;
    onCollapsedChange?: (collapsed: boolean) => void;
    collapsible?: boolean;
    mode?: 'fixed' | 'embedded';
    offsetTop?: string;
    layoutScope?: string;
    ariaLabel?: string;
    header?:
      | React.ReactNode
      | ((ctx: { collapsed: boolean; toggleCollapsed: () => void }) => React.ReactNode);
    toolbar?:
      | React.ReactNode
      | ((ctx: { collapsed: boolean; toggleCollapsed: () => void }) => React.ReactNode);
    footer?:
      | React.ReactNode
      | ((ctx: { collapsed: boolean; toggleCollapsed: () => void }) => React.ReactNode);
    className?: string;
  }>;

  export const CursorFeedbackToast: React.ComponentType<{ bus?: any }>;
  export const createCursorFeedbackBus: () => any;
  export const dsFeedbackToast: {
    success: (title: string, options?: any) => void;
    info: (title: string, options?: any) => void;
    warning: (title: string, options?: any) => void;
  };
}
