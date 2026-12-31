// Code only. Let one likely navigation benefit without competing with the
// first render, explicit intent, or mail requests on a constrained link.
export function idleRoute(current: string, unread: boolean) {
  switch (current) {
    case 'overview': return unread ? 'inbox' : 'aliases';
    case 'aliases': return 'inbox';
    case 'inbox':
    case 'vault': return 'aliases';
    default: return null;
  }
}

export function scheduleIdleRoute(allowed: () => boolean, load: () => void) {
  if (typeof window.requestIdleCallback !== 'function') return;
  let timer: number | undefined;
  let idle: number | undefined;
  let ended = false;
  function cancel() {
    window.clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback(idle);
    idle = undefined;
  }
  function schedule() {
    cancel();
    if (ended || document.hidden) return;
    timer = window.setTimeout(() => {
      if (document.readyState !== 'complete' || !allowed()) return;
      idle = window.requestIdleCallback(deadline => {
        idle = undefined;
        if (ended || document.hidden || deadline.timeRemaining() < 8 || !allowed()) return;
        dispose();
        load();
      });
    }, 2000);
  }
  function dispose() {
    ended = true;
    cancel();
    document.removeEventListener('visibilitychange', schedule);
  }
  document.addEventListener('visibilitychange', schedule);
  schedule();
  return dispose;
}
