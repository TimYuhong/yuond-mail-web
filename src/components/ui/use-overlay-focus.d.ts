import type { Context, MouseEventHandler } from 'react';

interface FocusHandlers {
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
}

export const rememberOverlayTrigger: MouseEventHandler<HTMLDivElement>;
export const InboxFocusContext: Context<{ current: HTMLElement | null } | null>;
export function useOverlayFocus(props: FocusHandlers): Required<FocusHandlers>;
