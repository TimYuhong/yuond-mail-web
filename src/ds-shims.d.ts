declare module '@/components/ui/*' {
  import type * as React from 'react';
  const AnyComp: React.ComponentType<any>;
  export const Button: React.ComponentType<
    React.ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
      size?: 'default' | 'xs' | 'sm' | 'lg' | 'icon' | 'icon-xs' | 'icon-sm' | 'icon-lg';
      asChild?: boolean;
    }
  >;
  export const buttonVariants: any;
  export const Card: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardTitle: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
  export const CardContent: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const CardFooter: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const Input: React.ComponentType<React.InputHTMLAttributes<HTMLInputElement>>;
  export const Checkbox: React.ComponentType<
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
      checked?: boolean | 'indeterminate';
      onCheckedChange?: (checked: boolean | 'indeterminate') => void;
    }
  >;
  export const Switch: React.ComponentType<
    Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
      checked?: boolean;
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
  export const DialogTrigger: React.ComponentType<any>;
  export const DialogPortal: React.ComponentType<any>;
  export const DialogClose: React.ComponentType<any>;
  export const DialogOverlay: React.ComponentType<any>;
  export const DialogContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { showCloseButton?: boolean }
  >;
  export const DialogHeader: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const DialogFooter: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { showCloseButton?: boolean }
  >;
  export const DialogTitle: React.ComponentType<React.HTMLAttributes<HTMLHeadingElement>>;
  export const DialogDescription: React.ComponentType<React.HTMLAttributes<HTMLParagraphElement>>;
  export const DropdownMenu: React.ComponentType<any>;
  export const DropdownMenuTrigger: React.ComponentType<any>;
  export const DropdownMenuContent: React.ComponentType<any>;
  export const DropdownMenuItem: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { variant?: 'default' | 'destructive'; disabled?: boolean }
  >;
  export const DropdownMenuLabel: React.ComponentType<any>;
  export const DropdownMenuSeparator: React.ComponentType<any>;
  export const Popover: React.ComponentType<any>;
  export const PopoverTrigger: React.ComponentType<any>;
  export const PopoverContent: React.ComponentType<any>;
  export const PopoverAnchor: React.ComponentType<any>;
  export const Tooltip: React.ComponentType<any>;
  export const TooltipProvider: React.ComponentType<{
    delayDuration?: number;
    children?: React.ReactNode;
  }>;
  export const TooltipTrigger: React.ComponentType<any>;
  export const TooltipContent: React.ComponentType<any>;
  export const Sheet: React.ComponentType<{
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }>;
  export const SheetTrigger: React.ComponentType<any>;
  export const SheetClose: React.ComponentType<any>;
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
    className?: string;
    children?: React.ReactNode;
  }>;
  export const TabsList: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const TabsTrigger: React.ComponentType<
    React.ButtonHTMLAttributes<HTMLButtonElement> & { value: string }
  >;
  export const TabsContent: React.ComponentType<
    React.HTMLAttributes<HTMLDivElement> & { value: string }
  >;
  export const ScrollArea: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const ScrollBar: React.ComponentType<any>;
  export const Skeleton: React.ComponentType<React.HTMLAttributes<HTMLDivElement>>;
  export const Toaster: React.ComponentType<any>;
  export const BlurFade: React.ComponentType<any>;
  export const BorderBeam: React.ComponentType<any>;
  export const MagicCard: React.ComponentType<any>;
  export const NumberTicker: React.ComponentType<any>;
  export const AnimatedThemeToggler: React.ComponentType<any>;
  export const AnimatedList: React.ComponentType<any>;
  export const AnimatedCircularProgressBar: React.ComponentType<any>;
  export const RippleButton: React.ComponentType<any>;
  export const Progress: React.ComponentType<any>;
  export const Slider: React.ComponentType<any>;
  export const Select: React.ComponentType<any>;
  export const SelectContent: React.ComponentType<any>;
  export const SelectGroup: React.ComponentType<any>;
  export const SelectItem: React.ComponentType<any>;
  export const SelectLabel: React.ComponentType<any>;
  export const SelectTrigger: React.ComponentType<any>;
  export const SelectValue: React.ComponentType<any>;
  export default AnyComp;
}

declare module '@/components/JellyRadio' {
  import type * as React from 'react';
  const JellyRadio: React.ComponentType<any>;
  export default JellyRadio;
}

declare module '@/components/MorphIcon' {
  import type * as React from 'react';
  const MorphIcon: React.ComponentType<any>;
  export default MorphIcon;
}

declare module '@/design-system/patterns' {
  import type * as React from 'react';
  export const StatKpiCard: React.ComponentType<any>;
  export const SectionCardHeading: React.ComponentType<any>;
  export const MetricListRow: React.ComponentType<any>;
  export const NotificationPopover: React.ComponentType<any>;
  export const CommandCombobox: React.ComponentType<any>;
  export const SearchableSelect: React.ComponentType<any>;
  export const FloatingSidebar: React.ComponentType<any>;
  export const JellyDock: React.ComponentType<any>;
  export const MorphingDialog: React.ComponentType<any>;
  export const MorphingPopover: React.ComponentType<any>;
  export const SpringDrawer: React.ComponentType<any>;
  export const CursorFeedbackToast: React.ComponentType<any>;
  export const createCursorFeedbackBus: any;
  export const dsFeedbackToast: any;
}
