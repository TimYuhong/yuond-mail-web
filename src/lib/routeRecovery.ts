// A failed ES module may stay rejected in the document's module map. Vite
// also records CSS preloads before they finish. A new document resets both.
export function isAssetFailure(error: unknown) {
  if (!(error instanceof Error)) return false;
  return /^Unable to preload CSS for /.test(error.message) ||
    (error.name === 'TypeError' &&
      /^(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module)/i.test(error.message));
}

const key = 'yuond:route-recovery';
const cooldown = 60_000;

export function reserveRecovery(storage: Pick<Storage, 'getItem' | 'setItem'>, now: number) {
  const last = Number(storage.getItem(key));
  if (last > 0 && now - last < cooldown) return false;
  storage.setItem(key, String(now));
  return storage.getItem(key) === String(now);
}

// Only called for the first visible route, never a hover, modal or API request.
// If persistence is blocked we cannot fence a reload loop, so leave it manual.
export function recoverInitialRoute() {
  if (document.hidden || navigator.onLine === false ||
      document.querySelector('[role="dialog"], [role="alertdialog"], input:focus, textarea:focus, [contenteditable]:focus')) return false;
  try {
    if (!reserveRecovery(window.sessionStorage, Date.now())) return false;
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}
