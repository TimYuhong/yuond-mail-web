import { idleRoute, scheduleIdleRoute } from './idleRoute';
import { modalLoaders, type ModalKey } from './modalLoaders';
import { useCallback, useEffect, useMemo, useRef, type ComponentType } from 'react';

export type LoadedComponentModule = { default: ComponentType };
export type ComponentLoader = () => Promise<LoadedComponentModule>;

export type RouteChunkKey =
  | 'overview'
  | 'inbox'
  | 'forwarding'
  | 'aliases'
  | 'vault'
  | 'accounts'
  | 'accountDetail'
  | 'logs'
  | 'tasks'
  | 'audit'
  | 'settings';

export type PreloadChunkKey = RouteChunkKey | 'inboxDrawer';
type IntentKey = PreloadChunkKey | ModalKey;
function isModal(key: IntentKey): key is ModalKey {
  return Object.prototype.hasOwnProperty.call(modalLoaders, key);
}
export type PreloadTrigger = 'hover' | 'focus' | 'press';

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

type NavigatorWithConnection = Navigator & {
  connection?: NetworkInformationLike;
  mozConnection?: NetworkInformationLike;
  webkitConnection?: NetworkInformationLike;
};

export interface PreloadPointerEventLike {
  pointerType?: string;
  isPrimary?: boolean;
  button?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export const HOVER_PRELOAD_DELAY_MS = 85;

const RAW_LOADERS: Record<PreloadChunkKey, ComponentLoader> = {
  overview: () => import('../pages/OverviewPage').then((m) => ({ default: m.OverviewPage })),
  inbox: () => import('../pages/InboxPage').then((m) => ({ default: m.InboxPage })),
  forwarding: () => import('../pages/ForwardingPage').then((m) => ({ default: m.ForwardingPage })),
  aliases: () => import('../pages/AliasesPage').then((m) => ({ default: m.AliasesPage })),
  vault: () => import('../pages/VaultPage').then((m) => ({ default: m.VaultPage })),
  accounts: () => import('../pages/AccountsPage').then((m) => ({ default: m.AccountsPage })),
  accountDetail: () =>
    import('../pages/AccountDetailPage').then((m) => ({ default: m.AccountDetailPage })),
  logs: () => import('../pages/LogsPage').then((m) => ({ default: m.LogsPage })),
  tasks: () => import('../pages/TasksPage').then((m) => ({ default: m.TasksPage })),
  audit: () => import('../pages/AuditPage').then((m) => ({ default: m.AuditPage })),
  settings: () => import('../pages/SettingsPage').then((m) => ({ default: m.SettingsPage })),
  inboxDrawer: () =>
    import('../components/InboxDrawer').then((m) => ({ default: m.InboxDrawer })),
};

// Keeps both in-flight and resolved promises; failed promises are evicted so retries re-import.
const chunkPromises = new Map<PreloadChunkKey, Promise<LoadedComponentModule>>();
// An already-preloaded route can mount synchronously without a fallback frame.
const loadedComponents = new WeakMap<ComponentLoader, ComponentType>();

export function getLoadedComponent(loader: ComponentLoader) {
  return loadedComponents.get(loader);
}

const activePreloads = new Set<IntentKey>();

function getConnection(): NetworkInformationLike | null {
  if (typeof navigator === 'undefined') return null;
  try {
    const nav = navigator as NavigatorWithConnection;
    return nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null;
  } catch {
    return null;
  }
}

function getPreloadPolicy(): 'off' | '3g' | 'normal' {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'off';
  if (navigator.onLine === false) return 'off';
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return 'off';

  const conn = getConnection();
  if (!conn) return 'normal';
  if (conn.saveData === true) return 'off';
  if (conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g') return 'off';
  if (conn.effectiveType === '3g') return '3g';
  return 'normal';
}

export function hasChunk(key: IntentKey): boolean {
  return isModal(key) ? modalLoaders[key].started() : chunkPromises.has(key);
}

export function loadChunk(key: PreloadChunkKey): Promise<LoadedComponentModule> {
  const existing = chunkPromises.get(key);
  if (existing) return existing;

  const promise = RAW_LOADERS[key]().then((module) => {
    const loader = key === 'inboxDrawer' ? loadInboxDrawer : ROUTE_LOADERS[key];
    loadedComponents.set(loader, module.default);
    return module;
  }).catch((err) => {
    if (chunkPromises.get(key) === promise) {
      chunkPromises.delete(key);
    }
    throw err;
  });

  chunkPromises.set(key, promise);
  return promise;
}

export function preloadChunk(key: IntentKey, trigger: PreloadTrigger = 'hover'): void {
  if (hasChunk(key)) return;

  const policy = getPreloadPolicy();
  if (policy === 'off') return;
  if (policy === '3g' && trigger === 'hover') return;
  if (activePreloads.size >= (policy === '3g' ? 1 : 2)) return;

  activePreloads.add(key);
  const job = isModal(key) ? modalLoaders[key]() : loadChunk(key);
  void job
    .catch(() => {})
    .finally(() => {
      activePreloads.delete(key);
    });
}

export const ROUTE_LOADERS: Record<RouteChunkKey, ComponentLoader> = {
  overview: () => loadChunk('overview'),
  inbox: () => loadChunk('inbox'),
  forwarding: () => loadChunk('forwarding'),
  aliases: () => loadChunk('aliases'),
  vault: () => loadChunk('vault'),
  accounts: () => loadChunk('accounts'),
  accountDetail: () => loadChunk('accountDetail'),
  logs: () => loadChunk('logs'),
  tasks: () => loadChunk('tasks'),
  audit: () => loadChunk('audit'),
  settings: () => loadChunk('settings'),
};

export const loadInboxDrawer: ComponentLoader = () => loadChunk('inboxDrawer');

export function useIntentPreloader(hoverDelayMs = HOVER_PRELOAD_DELAY_MS) {
  const timerRef = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => cancel, [cancel]);

  const onHoverStart = useCallback(
    (key: IntentKey | null, event?: PreloadPointerEventLike) => {
      if (!key) {
        cancel();
        return;
      }
      if (event?.pointerType && event.pointerType !== 'mouse') return;
      cancel();
      if (hasChunk(key)) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        preloadChunk(key, 'hover');
      }, hoverDelayMs);
    },
    [cancel, hoverDelayMs]
  );

  const onFocus = useCallback(
    (key: IntentKey | null) => {
      cancel();
      if (key) preloadChunk(key, 'focus');
    },
    [cancel]
  );

  const onPress = useCallback(
    (key: IntentKey | null, event?: PreloadPointerEventLike) => {
      if (!key) return;
      if (event) {
        if (event.isPrimary === false) return;
        if (
          event.pointerType === 'mouse' &&
          (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        ) {
          return;
        }
      }
      cancel();
      preloadChunk(key, 'press');
    },
    [cancel]
  );

  return useMemo(
    () => ({ onHoverStart, cancel, onFocus, onPress,
      bind: (key: IntentKey) => ({
        onPointerEnter: (event: PreloadPointerEventLike) => onHoverStart(key, event),
        onPointerLeave: cancel,
        onPointerCancel: cancel,
        onPointerDown: (event: PreloadPointerEventLike) => onPress(key, event),
        onFocus: () => onFocus(key),
      }),
    }),
    [onHoverStart, cancel, onFocus, onPress]
  );
}

// A single speculative route per authenticated shell. A failed attempt
// never loops in the background. Normal route navigation can retry it.
export function useIdleRoute(current: RouteChunkKey, unread: boolean) {
  const attempted = useRef(false);
  useEffect(() => {
    const target = idleRoute(current, unread);
    if (attempted.current || !target || hasChunk(target)) return;
    return scheduleIdleRoute(
      () => getPreloadPolicy() === 'normal' && !activePreloads.size && !hasChunk(target)
        && loadedComponents.has(ROUTE_LOADERS[current]),
      () => {
        attempted.current = true;
        preloadChunk(target);
      },
    );
  }, [current, unread]);
}
