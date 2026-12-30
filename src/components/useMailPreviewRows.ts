import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTableSpan } from '@/hooks/useTableSpan';

type PreviewItem = { id: number; alias_id?: number };

// Controls used inside mailbox rows; portals are rejected by row.contains().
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

// Keep a single origin through A → B → A and reversals. A manual scroll
// cancels follow/restore on every ancestor, including the mobile document.
export function usePreviewScroll(panelId: string | null, closing: number | 'exit' = 0, instant = false) {
  const origins = useRef(new Map<HTMLElement, number>());
  useLayoutEffect(() => {
    const saved = origins.current;
    if (!panelId) {
      if (instant) saved.forEach((top, el) => { el.scrollTop = top; });
      saved.clear();
      return;
    }
    const panel = document.getElementById(panelId);
    const fold = panel?.matches('.latest-preview-motion') ? panel : panel?.querySelector<HTMLElement>('.latest-preview-motion');
    const table = fold?.closest<HTMLElement>('[data-slot="table-container"], .inbox-history');
    const workspace = table?.closest<HTMLElement>('.yuond-workspace-scroll');
    if (!fold || !table || !workspace) return;
    // History exits in place. Only the incoming row should follow on a switch.
    if (closing === 'exit' && table.querySelector('[data-expanded]')) return;
    if (closing && !saved.size) return;
    const closingHeight = closing === 'exit' ? fold.offsetHeight : closing;
    const vault = table.closest<HTMLElement>('.vault-table-panel');
    const header = vault && table.querySelector('thead');
    const topbar = workspace.parentElement?.querySelector('[data-r51-shell-topbar]');
    const footer = table.parentElement?.querySelector('.op-table-footer');
    const outer = getComputedStyle(workspace).overflowY === 'auto' ? workspace : document.documentElement;
    const viewports = vault ? [table, vault, outer] :
      table.matches('.inbox-history') && getComputedStyle(table).overflowY === 'auto' ? [table, outer] : [outer];
    const ports = viewports.map(el => ({
      el, start: el.scrollTop, last: el.scrollTop, origin: saved.get(el),
      events: el === document.documentElement ? document : el,
    }));
    const observer = new ResizeObserver(([entry]) => {
      // Read once before any writes. The innermost scrollport takes the
      // movement first, passing only the unreachable distance to its parent.
      const visual = window.visualViewport;
      let top = Math.max(visual?.offsetTop ?? 0, topbar?.getBoundingClientRect().bottom ?? 0);
      let bottom = Math.min((visual?.offsetTop ?? 0) + (visual?.height ?? innerHeight),
        footer?.getBoundingClientRect().top ?? Infinity);
      const boxes = ports.map(({ el }) => {
        if (el !== document.documentElement) {
          const bounds = el.getBoundingClientRect();
          top = Math.max(top, bounds.top + (el === table ? header?.offsetHeight ?? 0 : 0));
          bottom = Math.min(bottom, bounds.bottom);
        }
        return { current: el.scrollTop, limit: Math.max(0, el.scrollHeight - el.clientHeight) };
      });
      const rect = fold.getBoundingClientRect();
      let delta = Math.min(rect.top - top, Math.max(0, rect.bottom - bottom));
      ports.forEach((port, index) => {
        const { current, limit } = boxes[index];
        const target = closingHeight
          ? port.start + ((port.origin ?? port.start) - port.start) * (1 - entry.contentRect.height / closingHeight)
          : current + delta;
        port.last = Math.max(0, Math.min(limit, target));
        if (Math.abs(port.last - current) < 0.5) return;
        if (!closingHeight && !saved.has(port.el)) saved.set(port.el, current);
        port.el.scrollTop = port.last;
        delta -= port.last - current;
      });
    });
    const controller = new AbortController();
    const detach = () => {
      observer.disconnect();
      controller.abort();
    };
    const stop = () => {
      saved.clear();
      detach();
    };
    const options = { passive: true, signal: controller.signal };
    for (const port of ports) {
      port.events.addEventListener('wheel', stop, options);
      port.events.addEventListener('touchmove', stop, options);
      port.events.addEventListener('scroll', () => {
        if (Math.abs(port.el.scrollTop - port.last) > 1) stop();
      }, options);
    }
    observer.observe(fold);
    return detach;
  }, [panelId, closing, instant]);
}

export function useMailPreviewRows(visibleItems: readonly PreviewItem[], reducedMotion: boolean) {
  const { colSpan, headerRef, prepareSpan } = useTableSpan();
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
    reducedMotion,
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
    const row = !reducedMotion && panelId ? document.getElementById(panelId) : null;
    const height = row?.querySelector('.latest-preview-motion')?.getBoundingClientRect().height;
    if (height) {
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
    prepareSpan(trigger);
    if (reopening) finishClosing(item.id);
    setOpeningHeight(height ?? 0);
    previewTrigger.current = trigger;
    setExpandedAliasId(item.id);
  }, [exits, collapsePreview, expandedAliasId, finishClosing, prepareSpan]);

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
    colSpan, headerRef,
    expandedAliasId, exits, openingHeight, toggleLatestPreview, closeLatestPreview, dismissPreview, finishClosing,
  };
}
