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
  return { colSpan, headerRef };
}
