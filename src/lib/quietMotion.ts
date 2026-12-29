import { useSyncExternalStore } from 'react';

const key = 'yuond:quiet-motion';
function subscribe(listener: () => void) {
  window.addEventListener(key, listener);
  return () => window.removeEventListener(key, listener);
}
function snapshot() { return document.documentElement.hasAttribute('data-quiet'); }
export function useQuietMotion() { return useSyncExternalStore(subscribe, snapshot, () => false); }
export function setQuietMotion(value: boolean) {
  document.documentElement.toggleAttribute('data-quiet', value);
  try { localStorage.setItem(key, String(value)); } catch { /* Private storage unavailable */ }
  window.dispatchEvent(new Event(key));
}
try {
  if (localStorage.getItem(key) === 'true') document.documentElement.setAttribute('data-quiet', '');
} catch { /* Follow the system preference */ }
