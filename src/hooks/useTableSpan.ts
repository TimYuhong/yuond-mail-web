import { useCallback, useState } from 'react';

// A fixed-layout table creates extra columns if a detail row spans hidden
// headers. Observe only the headers so CSS remains the source of truth for
// viewport, sidebar and credential-dependent column changes.
export function useTableSpan() {
  const [colSpan, setColSpan] = useState(1);
  const headerRef = useCallback((header: HTMLTableSectionElement | null) => {
    if (!header) return;
    const cells = header.querySelectorAll('th');
    const visible = new Set<Element>();
    let previous = 0;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      // Mobile cards have no visible header and use block layout.
      const count = visible.size || cells.length;
      if (count !== previous) setColSpan(count);
      previous = count;
    });
    cells.forEach(cell => observer.observe(cell));
    return () => observer.disconnect();
  }, []);
  // A click can beat the first ResizeObserver delivery. In that one case
  // read the header before mounting the fold. A single checkbox column
  // would wrap the loading hint vertically and animate to the wrong height.
  const prepareSpan = (trigger: HTMLElement) => {
    if (colSpan !== 1) return;
    const cells = trigger.closest('table')?.tHead?.rows[0]?.cells;
    if (!cells?.length) return;
    const count = Array.from(cells).filter(cell => cell.offsetWidth > 0).length;
    setColSpan(count || cells.length);
  };
  return { colSpan, headerRef, prepareSpan };
}
