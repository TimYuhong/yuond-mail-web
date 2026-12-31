import { startTransition, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useMailboxHighlight } from './MailActiveBackground';
import { useTableSpan } from '@/hooks/useTableSpan';
import { samplePreview } from '@/lib/browserPerformance';

type PreviewItem = { id: number; alias_id?: number };

// Keep the same interpolation as the running WAAPI fold, including easing.
// A click can arrive before the first paint or while an older row is closing.
// Reading the live table's geometry here would force layout on each click.
const folds = new WeakMap<HTMLElement, { animation: Animation; from: number; to: number }>();
export function trackFold(element: HTMLElement, animation: Animation, from: number, to: number) {
  folds.set(element, { animation, from, to });
}

export function foldHeight(element?: HTMLElement | null) {
  if (!element) return 0;
  const running = folds.get(element);
  if (!running) return parseFloat(element.style.height) || 0;
  const { from, to, animation } = running;
  if (animation.playState === 'finished') return to;
  const progress = animation.effect?.getComputedTiming().progress ?? 0;
  return from + (to - from) * progress;
}

// Reuse a single viewport observer across the visible date groups. Only
// the sentinel at a batch boundary changes when more rows are appended.
export function useMailboxReveal(onReveal: (keys: Set<string>) => void) {
  const handler = useRef(onReveal);
  useLayoutEffect(() => { handler.current = onReveal; }, [onReveal]);
  const observer = useRef<IntersectionObserver | null>(null);
  return useCallback((node: HTMLElement | null) => {
    if (!node || typeof IntersectionObserver === 'undefined') return;
    observer.current ??= new IntersectionObserver(entries => {
      const keys = new Set<string>();
      for (const entry of entries) {
        const key = entry.target.getAttribute('data-alias-reveal');
        if (key && entry.isIntersecting && entry.target.isConnected) keys.add(key);
      }
      if (keys.size) startTransition(() => handler.current(keys));
    }, { rootMargin: '400px 0px' });
    const active = observer.current;
    active.observe(node);
    return () => active.unobserve(node);
  }, []);
}

// Skip the non-interactive preview and its closing placeholder on all lists.
export function adjacentMailbox(row: HTMLTableRowElement, direction: 'ArrowUp' | 'ArrowDown') {
  const step = direction === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling';
  let adjacent = row[step];
  while (adjacent && !adjacent.matches('[data-alias-row]:not([inert])')) adjacent = adjacent[step];
  return adjacent instanceof HTMLElement ? adjacent : null;
}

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
function usePreviewScroll(panelId: string | null, closingHeight = 0, instant = false) {
  const origins = useRef(new Map<HTMLElement, number>());
  // Register before a fold mounts. ResizeObserver delivers the viewport
  // measurements before the incoming and outgoing folds write their heights.
  const measurements = useRef<ResizeObserver | null>(null);
  const measure = useRef<ResizeObserverCallback | null>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver((entries, source) => measure.current?.(entries, source));
    measurements.current = observer;
    return () => {
      observer.disconnect();
      measurements.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    const saved = origins.current;
    if (!panelId) {
      if (instant) saved.forEach((top, el) => { el.scrollTop = top; });
      saved.clear();
      return;
    }
    const panel = document.getElementById(panelId);
    const fold = panel?.matches('.latest-preview-motion') ? panel : panel?.querySelector<HTMLElement>('.latest-preview-motion');
    const table = fold?.closest<HTMLElement>('[data-slot="table-container"]');
    const workspace = table?.closest<HTMLElement>('.yuond-workspace-scroll');
    if (!fold || !table || !workspace) return;
    if (closingHeight && !saved.size) return;
    const vault = table.closest<HTMLElement>('.vault-table-panel');
    const header = vault && table.querySelector('thead');
    const topbar = workspace.parentElement?.querySelector('[data-r51-shell-topbar]');
    const footer = table.parentElement?.querySelector('.op-table-footer');
    // Do not read style or scrollTop in React's layout effect. Mounting a
    // full-span cell has just invalidated the table. Read after layout, and
    // only take a starting scroll offset for ports we moved on opening.
    const ancestors = vault ? [table, vault] : table.closest('#aliases-table-panel') ? [table] : [];
    const content = closingHeight ? null : fold.firstElementChild;
    const observer = measurements.current!;
    let followFrame = 0;
    let ports: { el: HTMLElement; start: number; origin?: number }[] | undefined;
    measure.current = entries => {
      if (!ports) {
        const outer = getComputedStyle(workspace).overflowY === 'auto' ? workspace : document.documentElement;
        ports = [...ancestors, outer].map(el => ({
          el, start: closingHeight && saved.has(el) ? el.scrollTop : 0, origin: saved.get(el),
        }));
      }
      if (closingHeight) {
        const progress = 1 - entries[0].contentRect.height / closingHeight;
        for (const port of ports) {
          if (port.origin === undefined) continue;
          port.el.scrollTop = port.start + (port.origin - port.start) * progress;
        }
        return;
      }

      // Read once before any writes. The innermost scrollport takes the
      // movement first, passing only the unreachable distance to its parent.
      const visual = window.visualViewport;
      let top = Math.max(visual?.offsetTop ?? 0, topbar?.getBoundingClientRect().bottom ?? 0);
      let bottom = Math.min((visual?.offsetTop ?? 0) + (visual?.height ?? innerHeight),
        footer?.getBoundingClientRect().top ?? Infinity);
      for (const { el } of ports) {
        if (el === document.documentElement) continue;
        const bounds = el.getBoundingClientRect();
        top = Math.max(top, bounds.top + (el === table ? header?.offsetHeight ?? 0 : 0));
        bottom = Math.min(bottom, bounds.bottom);
      }
      const rect = fold.getBoundingClientRect();
      const natural = entries.find(entry => entry.target === content);
      if (natural) {
        // An in-view fold needs no per-frame measurements. Recheck only if
        // the content reflows, allowing for earlier rows still closing above.
        let earliestTop = rect.top;
        for (const exit of workspace.getElementsByClassName('latest-mail-fold')) {
          const box = exit.parentElement!.getBoundingClientRect();
          if (box.top < rect.top) earliestTop -= box.height;
        }
        cancelAnimationFrame(followFrame);
        if (earliestTop >= top && rect.top + natural.contentRect.height <= bottom) {
          observer.unobserve(fold);
        } else {
          // Starting an ancestor observation inside its child's delivery can
          // trigger a ResizeObserver loop warning. Follow from the next frame.
          followFrame = requestAnimationFrame(() => observer.observe(fold));
        }
      }
      let delta = Math.min(rect.top - top, Math.max(0, rect.bottom - bottom));
      if (Math.abs(delta) < 0.5) return;
      const boxes = ports.map(({ el }) => ({
        current: el.scrollTop, limit: Math.max(0, el.scrollHeight - el.clientHeight),
      }));
      ports.forEach((port, index) => {
        const { current, limit } = boxes[index];
        const next = Math.max(0, Math.min(limit, current + delta));
        if (Math.abs(next - current) < 0.5) return;
        if (!saved.has(port.el)) saved.set(port.el, current);
        port.el.scrollTop = next;
        delta -= next - current;
      });
    };
    const controller = new AbortController();
    const detach = () => {
      cancelAnimationFrame(followFrame);
      observer.disconnect();
      measure.current = null;
      controller.abort();
    };
    const stop = () => {
      saved.clear();
      detach();
    };
    const options = { passive: true, signal: controller.signal };
    // Capture on the outermost ancestor so a manual scroll before the
    // first observer delivery can cancel tracking without forcing layout.
    for (const el of [...ancestors, workspace, document.documentElement]) {
      const events = el === document.documentElement ? document : el;
      events.addEventListener('wheel', stop, options);
      events.addEventListener('touchmove', stop, options);
      // A native scroll event can also be caused by scroll anchoring when
      // skipped rows become visible. Only user input cancels the follow.
      events.addEventListener('pointerdown', event => {
        if (event.target === el || event.target === document.documentElement) stop();
      }, options);
    }
    document.addEventListener('keydown', event => {
      if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) stop();
    }, options);
    observer.observe(content ?? fold);
    return detach;
  }, [panelId, closingHeight, instant]);
}

type PreviewState = {
  expandedAliasId: number | null;
  trigger: HTMLElement | null;
  openingHeight: number;
  exits: { id: number; height: number }[];
};

const closed: PreviewState = { expandedAliasId: null, trigger: null, openingHeight: 0, exits: [] };

export function useMailPreviewRows(visibleItems: readonly PreviewItem[], reducedMotion: boolean) {
  const { colSpan, headerRef, prepareSpan } = useTableSpan();
  const [preview, setPreview] = useState(closed);
  const { expandedAliasId, openingHeight, exits } = preview;
  const closingPreview = exits.at(-1);
  const captureHighlight = useMailboxHighlight(expandedAliasId, reducedMotion);

  // Selection and the trigger belong to the table row. The preview belongs to the mailbox.
  const expandedItem = expandedAliasId === null ? null : visibleItems.find(item => item.id === expandedAliasId);
  const panelId = expandedItem ? `latest-preview-${expandedItem.alias_id ?? expandedItem.id}` : null;
  usePreviewScroll(
    panelId ?? (closingPreview ? `closing-preview-${closingPreview.id}` : null),
    panelId ? undefined : closingPreview?.height,
    reducedMotion,
  );

  const finishClosing = useCallback((id: number) => {
    setPreview(state => state.exits.some(row => row.id === id)
      ? { ...state, exits: state.exits.filter(row => row.id !== id) }
      : state);
  }, []);

  const closeLatestPreview = useCallback(() => setPreview(closed), []);

  const toggle = useCallback((item?: PreviewItem, trigger?: HTMLElement) => {
    samplePreview();
    // Resolve committed progress before dispatch. Multiple clicks can
    // be batched into a single render, so the logical selection is resolved
    // in the updater. An intermediate row that never mounted must not exit.
    const row = !reducedMotion && panelId ? document.getElementById(panelId) : null;
    const height = foldHeight(row?.querySelector<HTMLElement>('.latest-preview-motion'));
    const departing = expandedAliasId !== null && height ? { id: expandedAliasId, height } : null;
    const reversing = item && exits.some(exit => exit.id === item.id)
      ? foldHeight(document.getElementById(`closing-preview-${item.id}`))
      : 0;
    captureHighlight(height ? row : null, trigger);
    if (trigger) prepareSpan(trigger);

    setPreview(state => {
      const next = item && item.id !== state.expandedAliasId ? item.id : null;
      const remaining = state.exits.filter(exit => exit.id !== next);
      const leaving = state.expandedAliasId === expandedAliasId
        ? departing
        : exits.find(exit => exit.id === state.expandedAliasId);
      if (leaving && !reducedMotion) remaining.push(leaving);
      return {
        expandedAliasId: next,
        trigger: next !== null && trigger ? trigger : null,
        openingHeight: next !== null && next === expandedAliasId ? openingHeight : reversing,
        exits: remaining,
      };
    });
  }, [expandedAliasId, exits, openingHeight, panelId, prepareSpan, reducedMotion, captureHighlight]);

  // Changing the open row should only repaint that row and the previous one.
  const currentToggle = useRef(toggle);
  useLayoutEffect(() => { currentToggle.current = toggle; }, [toggle]);
  const dismissPreview = useCallback(() => {
    currentToggle.current();
    preview.trigger?.focus({ preventScroll: true });
  }, [preview.trigger]);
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
