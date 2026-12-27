import { useCallback, useLayoutEffect, useRef, useState } from 'react';

type PreviewItem = { id: number };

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

export function useMailPreviewRows(visibleItems: readonly PreviewItem[], reducedMotion: boolean) {
  const [expandedAliasId, setExpandedAliasId] = useState<number | null>(null);
  const [closingPreview, setClosingPreview] = useState<{ id: number; height: number } | null>(null);
  const previewTrigger = useRef<HTMLElement | null>(null);

  const finishClosing = useCallback(() => setClosingPreview(null), []);

  const closeLatestPreview = useCallback(() => {
    previewTrigger.current = null;
    setExpandedAliasId(null);
    setClosingPreview(null);
  }, []);

  const collapsePreview = useCallback((restoreFocus: boolean) => {
    if (expandedAliasId === null) return;
    const row = document.getElementById(`latest-preview-${expandedAliasId}`);
    const height = row?.querySelector('.latest-preview-motion')?.getBoundingClientRect().height;
    setClosingPreview(height && !reducedMotion ? { id: expandedAliasId, height } : null);
    setExpandedAliasId(null);
    if (restoreFocus) previewTrigger.current?.focus();
    previewTrigger.current = null;
  }, [expandedAliasId, reducedMotion]);

  const dismissPreview = useCallback(() => collapsePreview(true), [collapsePreview]);

  const toggleLatestPreview = useCallback((item: PreviewItem, trigger: HTMLElement) => {
    collapsePreview(false);
    if (expandedAliasId === item.id) return;
    previewTrigger.current = trigger;
    setExpandedAliasId(item.id);
  }, [collapsePreview, expandedAliasId]);

  useLayoutEffect(() => {
    if (expandedAliasId !== null && !visibleItems.some((item) => item.id === expandedAliasId)) {
      closeLatestPreview();
    } else if (closingPreview && !visibleItems.some((item) => item.id === closingPreview.id)) {
      finishClosing();
    }
  }, [closeLatestPreview, closingPreview, expandedAliasId, finishClosing, visibleItems]);

  return {
    expandedAliasId, closingPreview, toggleLatestPreview, closeLatestPreview, dismissPreview, finishClosing,
  };
}
