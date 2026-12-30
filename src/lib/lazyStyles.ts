// Vite remembers a stylesheet URL as soon as it creates the link, even
// when the fetch fails. Keep track of links created by this import only.
// A later click after a failed hover must not mount an unstyled page.
const failed = new WeakMap<() => Promise<unknown>, HTMLLinkElement[]>();

function retryStyle(link: HTMLLinkElement, index: number, links: HTMLLinkElement[]) {
  if (link.sheet) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const retry = link.cloneNode(false) as HTMLLinkElement;
    retry.onload = () => resolve();
    retry.onerror = () => reject(new Error('Unable to preload CSS for ' + retry.href));
    links[index] = retry;
    link.replaceWith(retry);
  });
}

export async function loadWithStyles<T>(load: () => Promise<T>): Promise<T> {
  if (typeof document === 'undefined') return load();
  const pending = failed.get(load);
  if (pending) {
    // Keep the cascade order and await every retry, including shared CSS.
    const results = await Promise.allSettled(pending.map(retryStyle));
    const error = results.find(result => result.status === 'rejected');
    if (error?.status === 'rejected') throw error.reason;
    failed.delete(load);
  }
  // Vite inserts its preload links synchronously, then settles all CSS
  // requests before rejecting. Do no layout reads or scans on success.
  const links = document.head.getElementsByTagName('link');
  const start = links.length;
  const promise = load();
  const end = links.length;
  try {
    return await promise;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Unable to preload CSS for ')) {
      const missing = Array.from(links).slice(start, end)
        .filter(link => link.rel === 'stylesheet' && !link.sheet);
      if (missing.length) failed.set(load, missing);
    }
    throw error;
  }
}

// Only cache module code. Login and dialog data are still read on open.
export function sharedImport<T>(load: () => Promise<T>) {
  let current: Promise<T> | undefined;
  return Object.assign(() => {
    current ??= loadWithStyles(load).catch(error => {
      current = undefined;
      throw error;
    });
    return current;
  }, { started: () => !!current });
}
