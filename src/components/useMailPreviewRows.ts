import { useCallback, useLayoutEffect, useRef, useState } from 'react';

type PreviewItem = { id: number; alias_id?: number };

// Controls actually used inside Aliases/Vault rows; portals are rejected by row.contains().
const PREVIEW_IGNORE_SELECTOR = [
  'button',
  'a',
  'label',
  'input',
  'select',
  'textarea',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[aria-haspopup]',
].join(',');

// Row clicks only toggle the latest-mail preview on plain, non-interactive spots.
export function shouldToggleMailPreview(event: React.MouseEvent<HTMLTableRowElement>): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  const row = event.currentTarget;
  if (row.closest('[inert]')) return false;
  if (row.matches('[aria-disabled="true"], [data-preview-disabled="true"]')) return false;
  const target = event.target;
  // Portal content bubbles through React but lives outside the row DOM.
  if (!(target instanceof Element) || !row.contains(target)) return false;
  if (target.closest(PREVIEW_IGNORE_SELECTOR)) return false;
  if (target.closest('[disabled], [aria-disabled="true"], [data-disabled], [inert]')) return false;
  if (target.closest('[data-radix-popper-content-wrapper], [data-slot="popover-content"]')) return false;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) return false;
  return true;
}

// Follow the real fold size, including a reversal mid-animation. Use one
// scrollport per page and return control immediately on a user scroll.
export function usePreviewScroll(panelId: string | null, closing: number | 'exit' = 0) {
  const shift = useRef(0);
  useLayoutEffect(() => {
    const restore = shift.current;
    shift.current = 0;
    if (!panelId) return;
    const panel = document.getElementById(panelId);
    const fold = panel?.matches('.latest-preview-motion') ? panel : panel?.querySelector<HTMLElement>('.latest-preview-motion');
    if (!fold) return;
    const table = fold.closest<HTMLElement>('[data-slot="table-container"], .inbox-history');
    const workspace = fold.closest<HTMLElement>('.yuond-workspace-scroll');
    if (!table || !workspace) return;
    const vault = !!table.closest('.vault-table-panel');
    const localScroll = vault || (table.matches('.inbox-history') && getComputedStyle(table).overflowY === 'auto');
    const viewport = localScroll ? table : getComputedStyle(workspace).overflowY === 'auto'
      ? workspace : document.documentElement;
    const isDocument = viewport === document.documentElement;
    const footer = table.parentElement?.querySelector('.op-table-footer');
    const header = vault ? table.querySelector('thead') : null;
    // History exits in place. During a row switch only the incoming panel
    // may adjust scrolling, just like the shared mailbox table controller.
    if (closing === 'exit' && table.querySelector('[data-expanded]')) return;
    const closingHeight = closing === 'exit' ? fold.offsetHeight : closing;
    if (closing && (!restore || !closingHeight)) return;
    const start = viewport.scrollTop;
    let last = start;
    const observer = new ResizeObserver(([entry]) => {
      const current = viewport.scrollTop;
      let target = current;
      if (closingHeight > 0) {
        target = start - restore * (1 - entry.contentRect.height / closingHeight);
      } else {
        // Read all bounds before writing scrollTop. The document's rect moves
        // with scrollY, only nested scrollers have a fixed edge.
        const bounds = isDocument ? null : viewport.getBoundingClientRect();
        const rect = fold.getBoundingClientRect();
        const top = Math.max(0, bounds?.top ?? 0) + (header?.offsetHeight ?? 0);
        const bottom = Math.min(innerHeight, bounds?.bottom ?? Infinity, footer?.getBoundingClientRect().top ?? Infinity);
        target += Math.min(rect.top - top, Math.max(0, rect.bottom - bottom));
      }
      last = Math.max(0, target);
      if (Math.abs(last - current) >= 0.5) viewport.scrollTop = last;
      if (!closingHeight) shift.current = last - start;
    });
    const events = isDocument ? document : viewport;
    const detach = () => {
      observer.disconnect();
      events.removeEventListener('wheel', stop);
      events.removeEventListener('touchmove', stop);
      events.removeEventListener('scroll', onScroll);
    };
    const stop = () => {
      detach();
      shift.current = 0;
    };
    const onScroll = () => {
      if (Math.abs(viewport.scrollTop - last) > 1) stop();
    };
    observer.observe(fold);
    events.addEventListener('wheel', stop, { passive: true });
    events.addEventListener('touchmove', stop, { passive: true });
    events.addEventListener('scroll', onScroll);
    return detach;
  }, [panelId, closing]);
}

export function useMailPreviewRows(visibleItems: readonly PreviewItem[], reducedMotion: boolean) {
  const [expandedAliasId, setExpandedAliasId] = useState<number | null>(null);
  // Rapid A → B → C switches can have more than one fold in flight. Retain
  // only geometry until each exit finishes, never the old messages.
  const [exits, setExits] = useState<{ id: number; height: number }[]>([]);
  const closingPreview = exits.at(-1);
  const [openingHeight, setOpeningHeight] = useState(0);
  const previewTrigger = useRef<HTMLElement | null>(null);

  // Selection and the trigger belong to the table row. The preview belongs to the mailbox.
  const expandedItem = expandedAliasId === null ? null : visibleItems.find(item => item.id === expandedAliasId);
  const panelId = expandedItem ? `latest-preview-${expandedItem.alias_id ?? expandedItem.id}` : null;
  usePreviewScroll(
    panelId ?? (closingPreview ? `closing-preview-${closingPreview.id}` : null),
    panelId ? undefined : closingPreview?.height,
  );

  const finishClosing = useCallback((id: number) => {
    setExits(rows => rows.filter(row => row.id !== id));
  }, []);

  const closeLatestPreview = useCallback(() => {
    previewTrigger.current = null;
    setExpandedAliasId(null);
    setExits(rows => rows.length ? [] : rows);
  }, []);

  const collapsePreview = useCallback((restoreFocus: boolean) => {
    if (expandedAliasId === null) return;
    const row = panelId ? document.getElementById(panelId) : null;
    const height = row?.querySelector('.latest-preview-motion')?.getBoundingClientRect().height;
    if (height && !reducedMotion) {
      setExits(rows => [...rows, { id: expandedAliasId, height }]);
    }
    setExpandedAliasId(null);
    if (restoreFocus) previewTrigger.current?.focus({ preventScroll: true });
    previewTrigger.current = null;
  }, [expandedAliasId, panelId, reducedMotion]);

  const dismissPreview = useCallback(() => collapsePreview(true), [collapsePreview]);

  const toggle = useCallback((item: PreviewItem, trigger: HTMLElement) => {
    // An interrupted close should reverse from the current height, not start over at zero.
    const reopening = exits.some(row => row.id === item.id);
    const height = reopening
      ? document.getElementById(`closing-preview-${item.id}`)?.getBoundingClientRect().height
      : 0;
    collapsePreview(false);
    if (expandedAliasId === item.id) return;
    if (reopening) finishClosing(item.id);
    setOpeningHeight(height ?? 0);
    previewTrigger.current = trigger;
    setExpandedAliasId(item.id);
  }, [exits, collapsePreview, expandedAliasId, finishClosing]);

  // Changing the open row should only repaint that row and the previous one.
  const currentToggle = useRef(toggle);
  useLayoutEffect(() => { currentToggle.current = toggle; }, [toggle]);
  const toggleLatestPreview = useCallback((item: PreviewItem, trigger: HTMLElement) => {
    currentToggle.current(item, trigger);
  }, []);

  useLayoutEffect(() => {
    if (expandedAliasId !== null && !expandedItem) {
      closeLatestPreview();
    } else {
      for (const row of exits) {
        if (!visibleItems.some(item => item.id === row.id)) finishClosing(row.id);
      }
    }
  }, [closeLatestPreview, exits, expandedAliasId, expandedItem, finishClosing, visibleItems]);

  return {
    expandedAliasId, exits, openingHeight, toggleLatestPreview, closeLatestPreview, dismissPreview, finishClosing,
  };
}
