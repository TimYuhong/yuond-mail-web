declare module '@/components/ui/button' {
  import type * as React from 'react';
  type ButtonVariant = 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
  type ButtonSize =
    | 'default'
    | 'xs'
    | 'sm'
    | 'lg'
    | 'icon'
    | 'icon-xs'
    | 'icon-sm'
    | 'icon-lg';
  export const Button: React.ComponentType<
    React.ComponentPropsWithRef<'button'> & {
      variant?: ButtonVariant;
      size?: ButtonSize;
      asChild?: boolean;
    }
  >;
  export const buttonVariants: (props?: {
    variant?: ButtonVariant;
    size?: ButtonSize;
    className?: string;
  }) => string;
}

declare module '@/components/ui/card' {
  import type * as React from 'react';
  export const Card: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardFooter: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardTitle: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardAction: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardDescription: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardContent: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
}

declare module '@/components/ui/input' {
  import type * as React from 'react';
  export const Input: React.ComponentType<React.InputHTMLAttributes<HTMLInputElement> & React.RefAttributes<HTMLInputElement>>;
}

declare module '@/components/ui/checkbox' {
  import type * as React from 'react';
  export const Checkbox: React.ComponentType<
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
      checked?: boolean | 'indeterminate';
      defaultChecked?: boolean | 'indeterminate';
      onCheckedChange?: (checked: boolean | 'indeterminate') => void;
    }
  >;
}

declare module '@/components/ui/switch' {
  import type * as React from 'react';
  export const Switch: React.ComponentType<
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
      checked?: boolean;
      defaultChecked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      size?: 'sm' | 'default';
    }
  >;
}

declare module '@/components/ui/dialog' {
  import type * as React from 'react';
  export const Dialog: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    modal?: boolean;
    children?: React.ReactNode;
  }>;
  export const DialogTrigger: React.ComponentType<{ asChild?: boolean; children?: React.ReactNode }>;
  export const DialogPortal: React.ComponentType<{ children?: React.ReactNode }>;
  export const DialogClose: React.ComponentType<{ asChild?: boolean; children?: React.ReactNode }>;
  export const DialogOverlay: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const DialogContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      showCloseButton?: boolean;
      onOpenAutoFocus?: (event: Event) => void;
      onCloseAutoFocus?: (event: Event) => void;
    }
  >;
  export const DialogHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const DialogFooter: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { showCloseButton?: boolean }
  >;
  export const DialogTitle: React.ComponentType<React.HTMLAttributes<HTMLHeadingElement>>;
  export const DialogDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
}

declare module '@/components/ui/dropdown-menu' {
  import type * as React from 'react';
  export const DropdownMenu: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    modal?: boolean;
    children?: React.ReactNode;
  }>;
  export const DropdownMenuPortal: React.ComponentType<{ children?: React.ReactNode }>;
  export const DropdownMenuTrigger: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const DropdownMenuContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      align?: 'start' | 'center' | 'end';
      side?: 'top' | 'right' | 'bottom' | 'left';
      sideOffset?: number;
      alignOffset?: number;
    }
  >;
  export const DropdownMenuGroup: React.ComponentType<{ children?: React.ReactNode }>;
  export const DropdownMenuLabel: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { inset?: boolean }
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
      onCheckedChange?: (checked: boolean | 'indeterminate') => void;
      disabled?: boolean;
    }
  >;
  export const DropdownMenuRadioGroup: React.ComponentType<{
    value?: string;
    onValueChange?: (value: string) => void;
    children?: React.ReactNode;
  }>;
  export const DropdownMenuRadioItem: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { value?: string; disabled?: boolean }
  >;
  export const DropdownMenuSeparator: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const DropdownMenuShortcut: React.ComponentType<React.HTMLAttributes<HTMLSpanElement>>;
  export const DropdownMenuSub: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }>;
  export const DropdownMenuSubTrigger: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      asChild?: boolean;
      disabled?: boolean;
      inset?: boolean;
    }
  >;
  export const DropdownMenuSubContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      align?: 'start' | 'center' | 'end';
      sideOffset?: number;
    }
  >;
}

declare module '@/components/ui/popover' {
  import type * as React from 'react';
  export const Popover: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    modal?: boolean;
    children?: React.ReactNode;
  }>;
  export const PopoverTrigger: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const PopoverContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      align?: 'start' | 'center' | 'end';
      side?: 'top' | 'right' | 'bottom' | 'left';
      sideOffset?: number;
      alignOffset?: number;
      onOpenAutoFocus?: (event: Event) => void;
    }
  >;
  export const PopoverAnchor: React.ComponentType<{
    asChild?: boolean;
    children?: React.ReactNode;
  }>;
  export const PopoverHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const PopoverTitle: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const PopoverDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
}

declare module '@/components/ui/tooltip' {
  import type * as React from 'react';
  export const Tooltip: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    delayDuration?: number;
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
      align?: 'start' | 'center' | 'end';
    }
  >;
}

declare module '@/components/ui/sheet' {
  import type * as React from 'react';
  export const Sheet: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    modal?: boolean;
    children?: React.ReactNode;
  }>;
  export const SheetTrigger: React.ComponentType<{ asChild?: boolean; children?: React.ReactNode }>;
  export const SheetClose: React.ComponentType<{ asChild?: boolean; children?: React.ReactNode }>;
  export const SheetContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      side?: 'top' | 'right' | 'bottom' | 'left';
      showCloseButton?: boolean;
      onOpenAutoFocus?: (event: Event) => void;
    }
  >;
  export const SheetHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const SheetFooter: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const SheetTitle: React.ComponentType<React.HTMLAttributes<HTMLHeadingElement>>;
  export const SheetDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
}

declare module '@/components/ui/table' {
  import type * as React from 'react';
  export const Table: React.ComponentType<React.TableHTMLAttributes<HTMLTableElement>>;
  export const TableHeader: React.ComponentType<React.ComponentPropsWithRef<'thead'>>;
  export const TableBody: React.ComponentType<React.HTMLAttributes<HTMLTableSectionElement>>;
  export const TableFooter: React.ComponentType<React.HTMLAttributes<HTMLTableSectionElement>>;
  export const TableHead: React.ComponentType<React.ThHTMLAttributes<HTMLTableCellElement>>;
  export const TableRow: React.ComponentType<React.HTMLAttributes<HTMLTableRowElement>>;
  export const TableCell: React.ComponentType<React.TdHTMLAttributes<HTMLTableCellElement>>;
  export const TableCaption: React.ComponentType<React.HTMLAttributes<HTMLTableCaptionElement>>;
}

declare module '@/components/ui/tabs' {
  import type * as React from 'react';
  type TabsVariant = 'default' | 'line';
  export const Tabs: React.ComponentType<{
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string) => void;
    orientation?: 'horizontal' | 'vertical';
    dir?: 'ltr' | 'rtl';
    className?: string;
    children?: React.ReactNode;
  }>;
  export const TabsList: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { variant?: TabsVariant }
  >;
  export const TabsTrigger: React.ComponentType<
    React.ButtonHTMLAttributes<HTMLButtonElement> & { value: string }
  >;
  export const TabsContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { value: string }
  >;
  export const tabsListVariants: (props?: {
    variant?: TabsVariant;
    className?: string;
  }) => string;
}

declare module '@/components/ui/scroll-area' {
  import type * as React from 'react';
  export const ScrollArea: React.ComponentType<React.HTMLAttributes<HTMLDivElement> & {
    viewportRef?: React.Ref<HTMLDivElement>;
    viewportProps?: React.HTMLAttributes<HTMLDivElement>;
  }>;
  export const ScrollBar: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { orientation?: 'vertical' | 'horizontal' }
  >;
}

declare module '@/components/ui/skeleton' {
  import type * as React from 'react';
  export const Skeleton: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
}

declare module '@/components/ui/progress' {
  import type * as React from 'react';
  export const Progress: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { value?: number | null; max?: number }
  >;
}

declare module '@/components/ui/sonner' {
  import type * as React from 'react';
  export const Toaster: React.ComponentType<{
    position?:
      | 'top-left'
      | 'top-center'
      | 'top-right'
      | 'bottom-left'
      | 'bottom-center'
      | 'bottom-right';
    richColors?: boolean;
    theme?: 'light' | 'dark' | 'system';
    className?: string;
    style?: React.CSSProperties;
  }>;
}

declare module '@/components/ui/blur-fade' {
  import type * as React from 'react';
  import type { Variants } from 'motion/react';
  export const BlurFade: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & {
      duration?: number;
      delay?: number;
      offset?: number;
      direction?: 'up' | 'down' | 'left' | 'right';
      inView?: boolean;
      inViewMargin?: string;
      blur?: string;
      variant?: Variants;
    }
  >;
}

declare module '@/components/ui/border-beam' {
  import type * as React from 'react';
  import type { Transition } from 'motion/react';
  export const BorderBeam: React.ComponentType<{
    className?: string;
    size?: number;
    delay?: number;
    duration?: number;
    colorFrom?: string;
    colorTo?: string;
    transition?: Transition;
    style?: React.CSSProperties;
    reverse?: boolean;
    initialOffset?: number;
    borderWidth?: number;
  }>;
}

declare module '@/components/ui/animated-theme-toggler' {
  import type * as React from 'react';
  export const AnimatedThemeToggler: React.ComponentType<
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'> & {
      duration?: number;
      variant?: 'circle' | 'square' | 'triangle' | 'diamond' | 'hexagon' | 'rectangle' | 'star';
      fromCenter?: boolean;
      theme?: 'light' | 'dark';
      onThemeChange?: (next: 'light' | 'dark') => void;
    }
  >;
}

declare module '@/components/ui/number-ticker' {
  import type * as React from 'react';
  export const NumberTicker: React.ComponentType<
    React.HTMLAttributes<HTMLSpanElement> & {
      value: number;
      startValue?: number;
      direction?: 'up' | 'down';
      delay?: number;
      decimalPlaces?: number;
      damping?: number;
      stiffness?: number;
    }
  >;
}

declare module '@/components/ui/magic-card' {
  import type * as React from 'react';
  export const MagicCard: React.ComponentType<{
    children: React.ReactNode;
    className?: string;
    gradientSize?: number;
    gradientColor?: string;
    gradientOpacity?: number;
    gradientFrom?: string;
    gradientTo?: string;
    mode?: 'gradient' | 'orb';
    glowFrom?: string;
    glowTo?: string;
    glowAngle?: number;
    glowSize?: number;
    glowBlur?: number;
    glowOpacity?: number;
  }>;
}

declare module '@/components/ui/animated-list' {
  import type * as React from 'react';
  export const AnimatedListItem: React.ComponentType<{ children?: React.ReactNode }>;
  export const AnimatedList: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { delay?: number }
  >;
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
  import type { IconNode } from 'lucide';
  const MorphIcon: React.ComponentType<{
    icon?: IconNode | string;
    from?: IconNode | string;
    to?: IconNode | string;
    progress?: number;
    size?: number;
    color?: string;
    strokeWidth?: number;
    spring?: 'snappy' | 'smooth' | 'bouncy' | { stiffness: number; damping: number };
    reducedMotion?: 'never' | 'user' | 'always';
    label?: string;
    className?: string;
  }>;
  export default MorphIcon;
}

declare module '@/lib/usePrefersReducedMotion' {
  export default function usePrefersReducedMotion(): boolean;
}

declare module '@/design-system/patterns/CommandCombobox.jsx' {
  export { CommandCombobox as default } from '@/design-system/patterns';
}

declare module '@/design-system/patterns/CursorFeedbackToast.jsx' {
  export { CursorFeedbackToast as default, dsFeedbackToast } from '@/design-system/patterns';
}

declare module '@/design-system/patterns' {
  import type * as React from 'react';
  type PatternTone = 'coral' | 'teal' | 'blue' | 'gold' | 'neutral';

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

  type NotificationItem = {
    id: string | number;
    title: string;
    description: string;
    time: string;
    address?: string;
    color?: string;
  };

  export const NotificationPopover: React.ComponentType<{
    items: NotificationItem[];
    heading?: string;
    triggerLabel?: string;
    useAnimatedList?: boolean;
    onItemSelect?: (item: NotificationItem) => void;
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
    inputRef?: React.Ref<HTMLInputElement>;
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
      items: Array<{
        id: string;
        label: string;
        icon?: React.ComponentType<{
          className?: string;
          strokeWidth?: number;
          style?: React.CSSProperties;
          'aria-hidden'?: 'true' | boolean;
        }>;
        badge?: string;
      }>;
    }>;
    activeId?: string;
    onSelect?: (id: string) => void;
    collapsed?: boolean;
    defaultCollapsed?: boolean;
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

  type CursorFeedbackType = 'success' | 'info' | 'warning';

  interface CursorFeedbackOptions {
    description?: string;
    x?: number;
    y?: number;
    duration?: number;
  }

  interface CursorFeedbackItem {
    id: number;
    type: CursorFeedbackType;
    title: string;
    description: string;
    x: number;
    y: number;
    duration: number;
  }

  interface CursorFeedbackBus {
    ensurePointer: () => void;
    subscribe: (fn: (item: CursorFeedbackItem) => void) => () => void;
    success: (title: string, options?: CursorFeedbackOptions) => void;
    info: (title: string, options?: CursorFeedbackOptions) => void;
    warning: (title: string, options?: CursorFeedbackOptions) => void;
  }

  export const CursorFeedbackToast: React.ComponentType<{ bus?: CursorFeedbackBus }>;
  export const createCursorFeedbackBus: () => CursorFeedbackBus;
  export const dsFeedbackToast: CursorFeedbackBus;
}

declare module '@/design-system/patterns/EChartCard.jsx' {
  import type * as React from 'react';
  const EChartCard: React.ComponentType<{
    title: string;
    subtitle?: string;
    option: Record<string, unknown>;
    height?: number;
    isDemoData?: boolean;
    reducedMotion?: boolean;
    headerSlot?: React.ReactNode;
    footerNote?: string;
    className?: string;
  }>;
  export default EChartCard;
}

declare module '@/components/ui/animated-circular-progress-bar' {
  export const AnimatedCircularProgressBar: React.ComponentType<{
    max?: number;
    min?: number;
    value?: number;
    gaugePrimaryColor?: string;
    gaugeSecondaryColor?: string;
    strokeWidth?: number;
    gapPercent?: number;
    className?: string;
  }>;
}

declare module '@/design-system/tokens/chart.js' {
  export const CHART_TOKENS: {
    renderer: 'svg';
    palette: string[];
    axis: {
      labelColor: string;
      labelSize: number;
      gridlineColor: string;
      gridlineDash: [number, number];
      gridlineWidth: number;
    };
  };
}
