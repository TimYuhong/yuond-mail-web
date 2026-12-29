// Share browser listeners across rows, icons and controls. No global listener
// survives the last subscriber (including StrictMode's setup/cleanup replay).
export function sharedSignal(attach: (notify: () => void) => () => void) {
  const subscribers = new Set<() => void>();
  let detach: (() => void) | undefined;
  const notify = () => {
    for (const subscription of subscribers) subscription();
  };
  return (listener: () => void) => {
    const subscription = () => listener();
    subscribers.add(subscription);
    detach ??= attach(notify);
    return () => {
      if (!subscribers.delete(subscription) || subscribers.size) return;
      detach?.();
      detach = undefined;
    };
  };
}

export const quietSignal = sharedSignal(notify => {
  window.addEventListener('yuond:quiet-motion', notify);
  return () => window.removeEventListener('yuond:quiet-motion', notify);
});
