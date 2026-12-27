import { useCallback, useLayoutEffect, useRef, useState } from 'react';

type PreviewItem = { id: number };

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
