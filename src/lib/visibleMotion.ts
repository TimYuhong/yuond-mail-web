// Keep the box mounted while decorative work stops. Overlay exit animations
// must still finish so focus and scroll locks are released.
export function watchVisibility(element: Element, update: (visible: boolean) => void) {
  let visible = typeof IntersectionObserver === 'undefined';
  let disposed = false;
  let last: boolean | undefined;
  function sync() {
    const next = visible && !document.hidden;
    if (disposed || next === last) return;
    last = next;
    update(next);
  }
  const observer = visible ? null : new IntersectionObserver(entries => {
    visible = entries[entries.length - 1].isIntersecting;
    sync();
  });
  observer?.observe(element);
  document.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    disposed = true;
    observer?.disconnect();
    document.removeEventListener('visibilitychange', sync);
  };
}

export function pauseOffscreen(element: HTMLElement) {
  return watchVisibility(element, visible => element.toggleAttribute('data-paused', !visible));
}
