import { restoreTaskSession } from '../lib/tasks';
import { advanceArrival, mergeNotificationHistory, resumeArrival, watchArrival, type MailArrival } from '../lib/notificationHistory';
import React, { createContext, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '../lib/api';
import { copyText, formatShortTime } from '../lib/format';
import { mailCache } from '../lib/mailCache';
import { invalidateLatest, resetLatestSession } from '../lib/latestPreview';
import { matchesMailboxAddress } from '../lib/mailEvents';
import { createMailRefresh, createUnreadRefresh } from '../lib/mailRefresh';
import { useRecentFeed, type ArrivalSnapshotOptions } from './useRecentFeed';
import type { ArrivalRecord } from '../lib/recentCodes';
import { createVaultArrivalTracker } from '../lib/vaultArrivals';
import { noteSseSignal, resetDeliveryTiming } from '../lib/deliveryTiming';
import { TRACE_CLOCK_MAX_AGE } from '../lib/arrivalTrace';
import { createSseClockCalibrator, getMonoNowMs, getMonotonicUtcNowMs } from '../lib/sseTiming';
import { fetchPerformanceClock } from '../lib/perf';
import { sameVaultUnread, type VaultUnread } from '../lib/vaultUnread';
import { dsFeedbackToast } from '@/design-system/patterns/CursorFeedbackToast.jsx';
import type {
  MailListResponse,
  NewMailEvent,
  SessionInfo,
  UnreadEntry,
  VaultItem,
} from '../lib/types';

export const INBOX_PAGE_SIZE = 20;

export interface InboxListPrefetch {
  startedAt: number;
  controller: AbortController;
  response: Promise<MailListResponse>;
}

export interface InboxTarget {
  address: string;
  isVaulted?: boolean;
  initialMessageId?: number;
  takeFirstPage?: () => InboxListPrefetch | undefined;
  hasContinuousGlobalSse?: () => boolean;
}

export interface MailNotification {
  id: string;
  messageId?: number;
  isVaulted?: boolean;
  title: string;
  description: string;
  time: string;
  address?: string;
  color?: string;
  sender?: string;
  brand?: ArrivalRecord['brand'];
  senderDomain?: string;
  subject?: string;
}

export type { MailArrival };

export interface ExternalDelivery {
  alias_id: number;
  account_id: number;
  received_ms: number;
}
type MailListener = (addresses: string[], source?: 'poll', delivery?: ExternalDelivery) => void;

type DesktopNotifyPermission = NotificationPermission | 'unsupported';

const DESKTOP_NOTIFY_STORAGE_KEY = 'yuond_desktop_notify_enabled';
const PRIVACY_KEY = 'yuond_mail_hide_notification_details';

function readHideDetails(): boolean {
  try {
    return window.localStorage.getItem(PRIVACY_KEY) === '1';
  } catch {
    return false;
  }
}

function readDesktopNotifyPermission(): DesktopNotifyPermission {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

function readDesktopNotifyEnabled(): boolean {
  try {
    return window.localStorage.getItem(DESKTOP_NOTIFY_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function persistDesktopNotifyEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(DESKTOP_NOTIFY_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

interface AuthContextValue {
  booting: boolean;
  authenticated: boolean;
  sessionGen: number;
  inboxSessionKey: object;
  session: SessionInfo | null;
  sseConnected: boolean;
  unreadMap: Record<string, UnreadEntry>;
  notifications: MailNotification[];
  arrival: MailArrival | null;
  dismissArrival: () => void;
  hideDetails: boolean;
  setHideDetails: (next: boolean) => void;
  desktopNotifyEnabled: boolean;
  desktopNotifyPermission: DesktopNotifyPermission;
  setDesktopNotifyEnabled: (enabled: boolean) => Promise<void>;
  sendTestDesktopNotification: () => Promise<void>;
  subscribeMail: (listener: MailListener) => () => void;
  inboxTarget: InboxTarget | null;
  openInbox: (address: string, isVaulted?: boolean, initialMessageId?: number) => void;
  closeInbox: () => void;
  copyWithFeedback: (text: string, label?: string) => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUnread: () => Promise<void>;
  refreshVaultUnread: () => Promise<void>;
  // Only pass an unfiltered listVault response, before any client-side filtering.
  publishVaultUnread: (items: readonly VaultItem[], totalVaultCount?: number) => void;
  refreshSession: () => Promise<void>;
  handleSessionRevoked: () => void;
}

type AuthCore = Omit<AuthContextValue, 'unreadMap' | 'notifications' | 'arrival'>;
type MailAlerts = Pick<AuthContextValue, 'notifications' | 'arrival'>;

const AuthCoreContext = createContext<AuthCore | null>(null);
const UnreadContext = createContext<AuthContextValue['unreadMap'] | null>(null);
const VaultUnreadContext = createContext<VaultUnread | null>(null);
const MailAlertsContext = createContext<MailAlerts | null>(null);
const RecentContext = createContext<ReturnType<typeof useRecentFeed>['value'] | null>(null);

export function useRecentCodes() {
  const recent = useContext(RecentContext);
  if (!recent) throw new Error('Recent codes require AuthProvider');
  return recent;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [booting, setBooting] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [unreadMap, setUnreadMap] = useState<Record<string, UnreadEntry>>({});
  const [vaultUnread, setVaultUnread] = useState<VaultUnread | null>(null);
  const vaultTracker = useRef<ReturnType<typeof createVaultArrivalTracker> | null>(null);
  const [notifications, setNotifications] = useState<(MailNotification & { archivedMs: number; messageId: number; expiresAt: number })[]>([]);
  const [hideDetails, setHideDetailsState] = useState(readHideDetails);
  const hideDetailsRef = useRef(hideDetails);
  const [desktopNotifyEnabled, setDesktopNotifyEnabledState] = useState(readDesktopNotifyEnabled);
  const [desktopNotifyPermission, setDesktopNotifyPermission] =
    useState<DesktopNotifyPermission>(readDesktopNotifyPermission);
  const desktopNotifyEnabledRef = useRef(desktopNotifyEnabled);
  const activeNotificationsRef = useRef<Set<Notification>>(new Set());
  const notifSeqRef = useRef(0);
  const [arrival, setArrival] = useState<MailArrival | null>(null);
  const desktopCopy = useRef<(id: string) => void>(() => {});
  const dismissArrival = useCallback(() => setArrival(null), []);
  const clearCodes = useRef<() => void>(() => {});
  const openInboxRef = useRef<AuthCore['openInbox']>(() => {});
  const mailListeners = useRef(new Set<MailListener>());
  const subscribeMail = useCallback((listener: MailListener) => {
    mailListeners.current.add(listener);
    return () => {
      mailListeners.current.delete(listener);
    };
  }, []);
  const [inboxTarget, setInboxTarget] = useState<InboxTarget | null>(null);
  const inboxPrefetchRef = useRef<AbortController | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const offline = useRef(false);
  // Native reconnects reuse the EventSource, so identity alone cannot prove continuity.
  const globalReady = useRef<symbol | null>(null);
  const authGenRef = useRef(0);
  const [sessionGen, setSessionGen] = useState(0);
  // A route can keep a weak bookmark while the user visits another page.
  // Rotating the key invalidates it even when the inbox is unmounted.
  const [mailScope, setMailScope] = useState(0);
  const inboxSessionKey = useMemo(() => ({}), [sessionGen, hideDetails, mailScope]);
  const authenticatedRef = useRef(false);
  const sessionIdentityRef = useRef('');

  const unread = useMemo(() => createUnreadRefresh(
    signal => api.getUnreadSummary(signal),
    summary => setUnreadMap(prev => {
      const keys = Object.keys(summary);
      return keys.length === Object.keys(prev).length && keys.every(key =>
        Object.hasOwn(prev, key) && prev[key]?.total === summary[key]?.total &&
        prev[key]?.unread === summary[key]?.unread
      ) ? prev : summary;
    }),
    () => authenticatedRef.current && !document.hidden && !offline.current,
  ), []);
  const refreshUnread = useCallback(async () => {
    if (authenticatedRef.current) await unread.refresh();
  }, [unread]);
  const scheduleUnreadRefresh = unread.schedule;

  const resetVault = useCallback(() => {
    resetLatestSession();
    vaultTracker.current?.dispose();
    vaultTracker.current = null;
    setVaultUnread(null);
  }, []);

  const refreshVaultUnread = useCallback(async () => {
    if (!authenticatedRef.current || authGenRef.current !== sessionGen) return;
    await vaultTracker.current?.refreshUnread();
  }, [sessionGen]);

  const publishVaultUnread = useCallback((items: readonly VaultItem[], totalVaultCount?: number) => {
    if (!authenticatedRef.current || authGenRef.current !== sessionGen) return;
    vaultTracker.current?.publishUnread(items, totalVaultCount);
  }, [sessionGen]);

  const closeDesktopNotifications = useCallback(() => {
    activeNotificationsRef.current.forEach((notification) => {
      notification.onclick = null;
      try {
        notification.close();
      } catch {
        // ignore close errors
      }
    });
    activeNotificationsRef.current.clear();
  }, []);

  const closeActiveNotifications = useCallback(() => {
    closeDesktopNotifications();
    clearCodes.current();
    dismissArrival();
  }, [closeDesktopNotifications, dismissArrival]);

  const applyHideDetails = useCallback((next: boolean) => {
    if (next && !hideDetailsRef.current) closeDesktopNotifications();
    hideDetailsRef.current = next;
    setHideDetailsState(next);
  }, [closeDesktopNotifications]);

  const setHideDetails = useCallback((next: boolean) => {
    applyHideDetails(next);
    try {
      window.localStorage.setItem(PRIVACY_KEY, next ? '1' : '0');
    } catch {
      // The in-memory preference still applies when storage is unavailable.
    }
  }, [applyHideDetails]);

  useEffect(() => {
    const syncPrivacy = (event: StorageEvent) => {
      if (event.key === PRIVACY_KEY || event.key === null) applyHideDetails(event.newValue === '1');
    };
    window.addEventListener('storage', syncPrivacy);
    return () => window.removeEventListener('storage', syncPrivacy);
  }, [applyHideDetails]);

  const applySession = useCallback(
    (sess: SessionInfo) => {
      const nextIdentity = `${sess.admin?.id ?? ''}:${sess.admin?.username ?? ''}`;
      if (sessionIdentityRef.current && sessionIdentityRef.current !== nextIdentity) {
        resetDeliveryTiming();
        unread.reset();
        setUnreadMap({});
        resetVault();
        mailCache.clearAll();
        // 只清目录并隔离旧会话请求，保留 getSession/login 刚写入的新 CSRF。
        api.resetDirectorySession();
        inboxPrefetchRef.current?.abort();
        inboxPrefetchRef.current = null;
        setInboxTarget(null);
        setNotifications([]);
        closeActiveNotifications();
        authGenRef.current += 1;
        setSessionGen(authGenRef.current);
      }
      if (!authenticatedRef.current || sessionIdentityRef.current !== nextIdentity) {
        void restoreTaskSession(sess.admin?.username ?? '', sess.expires_at ?? '');
      }
      sessionIdentityRef.current = nextIdentity;
      authenticatedRef.current = true;
      setSession(sess);
      setAuthenticated(true);
    },
    [closeActiveNotifications, resetVault, unread]
  );

  const resetSessionState = useCallback(() => {
    authGenRef.current += 1;
    setSessionGen(authGenRef.current);
    authenticatedRef.current = false;
    resetDeliveryTiming();
    resetVault();
    sessionIdentityRef.current = '';
    inboxPrefetchRef.current?.abort();
    inboxPrefetchRef.current = null;
    api.resetSession();
    unread.reset();
    globalReady.current = null;
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    setAuthenticated(false);
    setSession(null);
    setSseConnected(false);
    setInboxTarget(null);
    setUnreadMap({});
    setNotifications([]);
    closeActiveNotifications();
  }, [closeActiveNotifications, resetVault, unread]);

  useEffect(() => {
    return () => {
      inboxPrefetchRef.current?.abort();
      inboxPrefetchRef.current = null;
      unread.reset();
      closeActiveNotifications();
    };
  }, [closeActiveNotifications, unread]);

  useEffect(() => {
    desktopNotifyEnabledRef.current = desktopNotifyEnabled;
  }, [desktopNotifyEnabled]);

  useEffect(() => {
    const syncPermission = () => {
      const permission = readDesktopNotifyPermission();
      setDesktopNotifyPermission(permission);
      if (permission !== 'granted' && desktopNotifyEnabledRef.current) {
        desktopNotifyEnabledRef.current = false;
        setDesktopNotifyEnabledState(false);
        persistDesktopNotifyEnabled(false);
        closeDesktopNotifications();
      }
    };
    syncPermission();
    window.addEventListener('focus', syncPermission);
    document.addEventListener('visibilitychange', syncPermission);
    return () => {
      window.removeEventListener('focus', syncPermission);
      document.removeEventListener('visibilitychange', syncPermission);
    };
  }, [closeDesktopNotifications]);

  const applyDesktopNotifyEnabled = useCallback(
    (enabled: boolean) => {
      if (!enabled) closeDesktopNotifications();
      desktopNotifyEnabledRef.current = enabled;
      setDesktopNotifyEnabledState(enabled);
      persistDesktopNotifyEnabled(enabled);
    },
    [closeDesktopNotifications]
  );

  const setDesktopNotifyEnabled = useCallback(
    async (enabled: boolean) => {
      if (!enabled) {
        applyDesktopNotifyEnabled(false);
        return;
      }
      if (typeof Notification === 'undefined') {
        setDesktopNotifyPermission('unsupported');
        applyDesktopNotifyEnabled(false);
        toast.error('当前浏览器不支持桌面通知');
        return;
      }
      let permission = Notification.permission;
      if (permission === 'default') {
        try {
          permission = await Notification.requestPermission();
        } catch {
          permission = Notification.permission;
        }
      }
      setDesktopNotifyPermission(permission);
      if (permission === 'granted') {
        applyDesktopNotifyEnabled(true);
      } else {
        applyDesktopNotifyEnabled(false);
        toast.error(
          permission === 'denied'
            ? '浏览器已拦截通知权限，请在地址栏的网站权限设置中允许通知后再试'
            : '未获得通知权限，请在浏览器地址栏的权限设置中开启通知'
        );
      }
    },
    [applyDesktopNotifyEnabled]
  );

  const sendTestDesktopNotification = useCallback(async () => {
    const permission = readDesktopNotifyPermission();
    setDesktopNotifyPermission(permission);
    if (permission === 'unsupported') {
      toast.error('当前浏览器不支持桌面通知');
      return;
    }
    if (permission !== 'granted') {
      toast.error('请先开启桌面新邮件提醒并允许浏览器通知权限');
      return;
    }
    try {
      const notification = new Notification('Yuond Mail 通知测试', {
        body: '收到新验证码或登录链接时会在这里实时提醒',
      });
      activeNotificationsRef.current.add(notification);
      notification.onclose = () => {
        activeNotificationsRef.current.delete(notification);
      };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '发送测试通知失败');
    }
  }, []);

  const handleSessionRevoked = useCallback(() => {
    if (!authenticatedRef.current) return;
    resetSessionState();
    toast.error('登录会话已失效，请重新登录');
  }, [resetSessionState]);

  const copyWithFeedback = useCallback(async (text: string, label = '已复制') => {
    if (!text) {
      toast.error('没有可复制的内容');
      return;
    }
    const ok = await copyText(text);
    if (ok) {
      dsFeedbackToast.success(label);
    } else {
      toast.error('复制失败，请手动复制');
    }
  }, []);
  const isCurrent = useCallback(
    () => authenticatedRef.current && authGenRef.current === sessionGen,
    [sessionGen]
  );
  const loginToast = useRef<string | number | null>(null);
  const onSnapshot = useCallback((rows: ArrivalRecord[], newest?: ArrivalRecord, options?: ArrivalSnapshotOptions) => {
    if (!isCurrent()) return;
    if (options?.reset) {
      setNotifications([]);
      setArrival(null);
      return;
    }
    const incoming = rows.map(row => ({
      id: row.id, address: row.address, isVaulted: row.isVaulted,
      archivedMs: row.archivedMs, messageId: row.messageId, expiresAt: row.expiresAt,
      sender: row.sender, brand: row.brand, senderDomain: row.senderDomain,
      subject: row.subject, title: row.sender || '新邮件',
      description: '点击打开邮件', time: formatShortTime(new Date(row.receivedMs).toISOString()),
    }));
    const now = Date.now();
    setNotifications(previous => mergeNotificationHistory(previous, incoming, Boolean(options?.partial), now));
    // The top-center login success toast can cover the first copy button.
    // Leave error messages, copy feedback and all other toasts untouched.
    if (newest && loginToast.current !== null) {
      toast.dismiss(loginToast.current);
      loginToast.current = null;
    }
    setArrival(current => advanceArrival(current, rows, newest, options));
    if (!newest || options?.freezeArrival || !desktopNotifyEnabledRef.current || typeof Notification === 'undefined' ||
        Notification.permission !== 'granted' || (document.visibilityState === 'visible' && document.hasFocus())) return;
    // Desktop notifications can outlive the tab. Never embed the code in the OS history.
    const { id, address, isVaulted, messageId, sender, subject } = newest;
    const hidden = hideDetailsRef.current;
    try {
      const n = new Notification(hidden ? 'Yuond Mail' : sender || '新邮件', {
        body: hidden ? '收到一封新邮件' : subject || '点击查看来信',
        tag: 'yuond-mail-' + id,
      });
      activeNotificationsRef.current.add(n);
      n.onclose = () => activeNotificationsRef.current.delete(n);
      n.onclick = () => {
        n.close();
        if (!isCurrent() || !desktopNotifyEnabledRef.current || Notification.permission !== 'granted') return;
        window.focus();
        if (!hidden && !hideDetailsRef.current) desktopCopy.current(id);
        openInboxRef.current(address, isVaulted, messageId);
      };
    } catch {
      setDesktopNotifyPermission(readDesktopNotifyPermission());
    }
  }, [isCurrent]);
  const recent = useRecentFeed({
    waitForStream: true,
    authenticated, sessionGen, isCurrent, onRevoked: handleSessionRevoked, onSnapshot,
  });
  clearCodes.current = recent.clear;
  desktopCopy.current = id => {
    const code = recent.value.codes.find(item => item.id === id);
    if (code) void recent.value.copyCode(code).then(ok => {
      if (ok && isCurrent()) dsFeedbackToast.success('已复制验证码');
    });
  };
  const syncArrivals = recent.refresh;
  const pushArrival = recent.push;
  const arrivalId = arrival?.id;
  useEffect(() => {
    if (!recent.paused && arrival?.queued) {
      const now = Date.now();
      setArrival(current => resumeArrival(current, now));
    }
  }, [recent.paused, arrival?.queued]);
  const remaining = useRef(6500);
  const expiresAt = arrival?.expiresAt;
  useEffect(() => { remaining.current = 6500; }, [arrivalId]);
  useEffect(() => {
    if (!arrivalId || !expiresAt || recent.paused) return;
    const stop = watchArrival(document, remaining.current, expiresAt, () => {
      setArrival(current => current?.id === arrivalId ? null : current);
    });
    return () => { remaining.current = stop(); };
  }, [arrivalId, expiresAt, recent.paused]);

  const refreshSession = useCallback(async () => {
    const gen = authGenRef.current;
    const sess = await api.getSession(true);
    if (gen !== authGenRef.current) return;
    applySession(sess);
  }, [applySession]);

  useEffect(() => {
    api.onUnauthorized = () => {
      resetSessionState();
    };
    let active = true;
    const gen = authGenRef.current;
    (async () => {
      try {
        const sess = await api.getSession(true);
        if (!active || gen !== authGenRef.current) return;
        applySession(sess);
      } catch {
        if (!active || gen !== authGenRef.current) return;
        authenticatedRef.current = false;
        setAuthenticated(false);
      } finally {
        // Let React yield between parts of the first workspace render. Session
        // updates, revocation and subsequent user actions remain urgent.
        if (active) startTransition(() => setBooting(false));
      }
    })();
    return () => {
      active = false;
    };
  }, [applySession, resetSessionState]);

  useEffect(() => {
    if (!authenticated) {
      if (esRef.current) {
        esRef.current.close();
        esRef.current = null;
      }
      setSseConnected(false);
      return;
    }

    let disposed = false;
    offline.current = false;
    let connectedOnce = false;
    let disconnected = false;
    let retryTimer: number | undefined;
    const clock = createSseClockCalibrator({ fetchSample: fetchPerformanceClock });
    const active = () => !disposed && authenticatedRef.current && authGenRef.current === sessionGen;
    const tracker = createVaultArrivalTracker(null, (summary) => {
      if (active()) setVaultUnread(previous => sameVaultUnread(previous, summary) ? previous : summary);
    }, sessionGen, () => {
      if (!active()) return;
      api.resetInboxScope();
      setMailScope(scope => scope + 1);
      window.dispatchEvent(new Event('yuond:mail-scope'));
    }, true);
    vaultTracker.current = tracker;
    // Start the three authoritative snapshots together after subscription.
    // A slow or unavailable stream must never hold up login or suppress catch-up.
    let started = false;
    const bootstrap = () => {
      if (started || !active()) return;
      started = true;
      void refreshUnread();
      tracker.start();
      syncArrivals(false, 'initial');
    };
    const startupTimer = window.setTimeout(bootstrap, typeof EventSource === 'undefined' ? 0 : 120);
    const revalidate = (flags = true, counts = true) => {
      if (document.hidden || !active()) return;
      if (counts) scheduleUnreadRefresh();
      // The regular listener probes *above* the pin. A server resync (for
      // example another session marking mail read) also changes existing rows.
      if (flags) window.dispatchEvent(new Event('yuond:mail-flags'));
      mailListeners.current.forEach((listener) => listener([]));
    };
    const clearRetry = () => {
      if (retryTimer === undefined) return;
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    let restoredAt = -Infinity;
    const onVisible = (event: Event) => {
      if (document.hidden) {
        api.invalidateLists(false);
        clock.invalidate();
        return;
      }
      if (!active()) return;
      // A restored tab usually emits both visibilitychange and focus.
      if (event.type === 'focus' && performance.now() - restoredAt < 200) return;
      if (event.type !== 'focus') restoredAt = performance.now();
      if (offline.current) {
        if (event.type === 'focus' || !navigator.onLine) return;
        onOnline();
        return;
      }
      const es = esRef.current;
      const open = typeof EventSource !== 'undefined' && es?.readyState === EventSource.OPEN;
      api.invalidateLists(open && !!globalReady.current);
      const closed = !es ||
        (typeof EventSource !== 'undefined' && es.readyState === EventSource.CLOSED);
      if (closed) connect();
      else if (open && !clock.hasStarted()) clock.recalibrate();
      // Focus alone does not break SSE continuity or invalidate warmed rows.
      if (event.type === 'pageshow' || (event.type === 'visibilitychange' &&
          (!globalReady.current || !open))) {
        invalidateLatest();
      }
      revalidate(event.type !== 'focus' || !open);
      syncArrivals(true, 'focus');
      void tracker.refreshUnread();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onVisible(event);
    };

    const onReady = () => {
      if (!active()) return;
      if (disconnected) clock.recalibrate();
      else clock.triggerPostConnect();
      globalReady.current ??= Symbol();
      setSseConnected(true);
      window.clearTimeout(startupTimer);
      const catchUp = started;
      api.invalidateLists(!document.hidden);
      if (catchUp) syncArrivals(connectedOnce || disconnected, 'reconnect');
      else bootstrap();
      // A bounded snapshot reconciles gaps even if the server process restarted.
      if (!connectedOnce || disconnected) {
        invalidateLatest();
        revalidate(true, catchUp);
        if (connectedOnce) tracker.reconnect(++notifSeqRef.current);
        else if (catchUp) void tracker.refreshUnread();
      }
      connectedOnce = true;
      disconnected = false;
    };

    const onMail = (ev: MessageEvent) => {
      if (!active()) return;
      const startedAtMonoMs = getMonoNowMs();
      const receivedUtcMs = getMonotonicUtcNowMs();
      const estimate = clock.getEstimate();
      if (estimate && startedAtMonoMs - estimate.sampledAtMonoMs > TRACE_CLOCK_MAX_AGE) {
        clock.recalibrate();
      }
      setSseConnected(true);
      let addresses: string[] = [];
      let parsed: NewMailEvent | undefined;
      try {
        parsed = JSON.parse(ev.data);
        if (Array.isArray(parsed?.addresses)) {
          addresses = parsed.addresses.filter((a) => typeof a === 'string' && a.trim());
        }
      } catch {
        // Without reliable routing data, refresh all open views.
      }
      if (addresses.length) addresses.forEach((address) => invalidateLatest(address));
      else invalidateLatest();
      api.invalidateLists();
      // pushArrival validates exact routing, scope, timestamps and duplicates.
      const precise = parsed && pushArrival(parsed, { startedAtMonoMs, receivedUtcMs, clock: estimate });
      if (!document.hidden) scheduleUnreadRefresh(precise === true);
      const delivery = precise && parsed ? (parsed.recent as { items: ExternalDelivery[] }).items[0] : undefined;
      mailListeners.current.forEach((listener) => listener(addresses, undefined, delivery));
      if (precise) return;
      try { noteSseSignal(sessionGen); } catch { /* timing is best-effort */ }
      syncArrivals(true, 'live');
    };

    const onVaultChanged = () => {
      if (!active()) return;
      api.invalidateLists();
      setSseConnected(true);
      // Redacted inserts do not by themselves imply a membership change.
      // The tracker checks the authenticated list before resetting the pin.
      tracker.changed(++notifSeqRef.current);
      try { noteSseSignal(sessionGen); } catch { /* timing is best-effort */ }
      syncArrivals(true, 'live');
      revalidate(false);
    };

    const onRevoked = () => {
      if (active()) handleSessionRevoked();
    };

    function connect() {
      if (!active() || offline.current || typeof EventSource === 'undefined') return;
      clearRetry();
      const previous = esRef.current;
      if (previous) {
        esRef.current = null;
        previous.close();
        globalReady.current = null;
        disconnected = true;
      }
      if (!disconnected) clock.startPreConnect();
      const es = new EventSource(api.getEventsUrl(), { withCredentials: true });
      esRef.current = es;
      es.addEventListener('ready', () => {
        if (esRef.current === es) onReady();
      });
      es.addEventListener('new_mail', (event) => {
        if (esRef.current === es) onMail(event as MessageEvent);
      });
      es.addEventListener('vault_changed', () => {
        if (esRef.current === es) onVaultChanged();
      });
      es.addEventListener('resync_required', () => {
        if (!active() || esRef.current !== es) return;
        api.invalidateLists();
        setSseConnected(true);
        invalidateLatest();
        tracker.reconnect(++notifSeqRef.current);
        try { noteSseSignal(sessionGen); } catch { /* timing is best-effort */ }
        syncArrivals(true, 'live');
        revalidate();
      });
      es.addEventListener('revoked', () => {
        if (esRef.current === es) onRevoked();
      });
      es.onerror = () => {
        if (!active() || esRef.current !== es) return;
        api.invalidateLists(false);
        invalidateLatest();
        globalReady.current = null;
        disconnected = true;
        setSseConnected(false);
        // CONNECTING retries natively. CLOSED requires a new EventSource.
        if (es.readyState === EventSource.CLOSED) {
          clearRetry();
          retryTimer = window.setTimeout(() => {
            retryTimer = undefined;
            connect();
          }, 5000);
        }
      };
    }
    connect();

    const onOffline = () => {
      if (!active() || offline.current) return;
      // Browsers can leave an unusable stream OPEN during a network change.
      // Only trust an observed offline event, not navigator.onLine at startup.
      offline.current = true;
      api.invalidateLists(false);
      clock.invalidate();
      disconnected = true;
      clearRetry();
      globalReady.current = null;
      const old = esRef.current;
      esRef.current = null;
      old?.close();
      invalidateLatest();
      setSseConnected(false);
    };
    const onOnline = () => {
      if (!active()) return;
      offline.current = false;
      const es = esRef.current;
      if (typeof EventSource !== 'undefined' && (!es || es.readyState === EventSource.CLOSED)) {
        // ready performs the catch-up once the new stream has subscribed.
        connect();
        return;
      }
      if (es && disconnected) return;
      if (document.hidden) return;
      invalidateLatest();
      syncArrivals(true, 'reconnect');
      revalidate();
      void tracker.refreshUnread();
    };

    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      disposed = true;
      api.invalidateLists(false);
      window.clearTimeout(startupTimer);
      resetLatestSession();
      tracker.dispose();
      clock.dispose();
      vaultTracker.current = null;
      clearRetry();
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      globalReady.current = null;
      esRef.current?.close();
      esRef.current = null;
      setSseConnected(false);
    };
  }, [authenticated, sessionGen, handleSessionRevoked, syncArrivals, pushArrival, scheduleUnreadRefresh, refreshUnread]);

  useEffect(() => {
    if (!authenticated || sseConnected) return;
    const inboxTimer = window.setInterval(() => {
      if (!document.hidden && !offline.current) mailListeners.current.forEach((listener) => listener([], 'poll'));
    }, 5000);
    const unreadTimer = window.setInterval(() => {
      if (document.hidden || offline.current) return;
      scheduleUnreadRefresh();
      void vaultTracker.current?.refreshUnread();
      syncArrivals(true, 'poll');
    }, 10000);
    return () => {
      window.clearInterval(inboxTimer);
      window.clearInterval(unreadTimer);
    };
  }, [authenticated, sseConnected, scheduleUnreadRefresh, syncArrivals]);

  const login = useCallback(
    async (username: string, password: string) => {
      resetLatestSession();
      mailCache.clearAll();
      const gen = authGenRef.current;
      const sess = await api.login(username, password);
      if (gen !== authGenRef.current) return;
      applySession(sess);
      loginToast.current = toast.success('登录成功');
    },
    [applySession]
  );

  const logout = useCallback(async () => {
    const logoutPromise = api.logout();
    resetSessionState();
    const postResetGen = authGenRef.current;
    try {
      await logoutPromise;
    } catch {
      // ignore
    } finally {
      if (postResetGen === authGenRef.current) {
        mailCache.clearAll();
      }
    }
  }, [resetSessionState]);

  const openInbox = useCallback((address: string, isVaulted = false, initialMessageId?: number) => {
    inboxPrefetchRef.current?.abort();
    const readyAtPrefetch =
      globalReady.current && esRef.current?.readyState === EventSource.OPEN ? globalReady.current : null;
    const hasContinuousGlobalSse = () =>
      readyAtPrefetch !== null &&
      readyAtPrefetch === globalReady.current &&
      esRef.current?.readyState === EventSource.OPEN;
    const controller = new AbortController();
    const startedAt = performance.now();
    const response = api.listMessages(address, { limit: INBOX_PAGE_SIZE, signal: controller.signal });
    // The drawer handles the original rejection. Closing before mount may leave it unclaimed.
    void response.catch(() => {});
    let pending: InboxListPrefetch | undefined = { startedAt, controller, response };
    // During lazy loading the drawer cannot observe pushes yet. Discard a stale
    // page once and let its normal initial load fetch the replacement.
    const unsubscribe = subscribeMail((addresses, source) => {
      if (source !== 'poll' && pending && matchesMailboxAddress(addresses, address)) controller.abort();
    });
    const release = () => {
      pending = undefined;
      unsubscribe();
      controller.signal.removeEventListener('abort', release);
      if (inboxPrefetchRef.current === controller) inboxPrefetchRef.current = null;
    };
    controller.signal.addEventListener('abort', release);
    const takeFirstPage = () => {
      const first = pending;
      if (first) release();
      return first;
    };
    inboxPrefetchRef.current = controller;
    setInboxTarget({ address, isVaulted, initialMessageId, takeFirstPage, hasContinuousGlobalSse });
  }, [subscribeMail]);
  openInboxRef.current = openInbox;

  const closeInbox = useCallback(() => {
    if (inboxTarget) invalidateLatest(inboxTarget.address);
    inboxPrefetchRef.current?.abort();
    inboxPrefetchRef.current = null;
    setInboxTarget(null);
    if (authenticated && !inboxTarget?.isVaulted) scheduleUnreadRefresh();
  }, [authenticated, inboxTarget, scheduleUnreadRefresh]);

  const core = useMemo<AuthCore>(() => ({
    booting, authenticated, sessionGen, inboxSessionKey, session, sseConnected, dismissArrival, hideDetails, setHideDetails,
    desktopNotifyEnabled, desktopNotifyPermission, setDesktopNotifyEnabled,
    sendTestDesktopNotification, subscribeMail, inboxTarget, openInbox, closeInbox,
    copyWithFeedback, login, logout, refreshUnread, refreshVaultUnread, publishVaultUnread, refreshSession, handleSessionRevoked,
  }), [
    booting, authenticated, sessionGen, inboxSessionKey, session, sseConnected, dismissArrival, hideDetails, setHideDetails,
    desktopNotifyEnabled, desktopNotifyPermission, setDesktopNotifyEnabled,
    sendTestDesktopNotification, subscribeMail, inboxTarget, openInbox, closeInbox,
    copyWithFeedback, login, logout, refreshUnread, refreshVaultUnread, publishVaultUnread, refreshSession, handleSessionRevoked,
  ]);
  const alerts = useMemo(() => ({ notifications, arrival }), [notifications, arrival]);

  return (
    <AuthCoreContext.Provider value={core}>
      <UnreadContext.Provider value={unreadMap}>
        <VaultUnreadContext.Provider value={vaultUnread}>
          <RecentContext.Provider value={recent.value}>
            <MailAlertsContext.Provider value={alerts}>{children}</MailAlertsContext.Provider>
          </RecentContext.Provider>
        </VaultUnreadContext.Provider>
      </UnreadContext.Provider>
    </AuthCoreContext.Provider>
  );
}

export function useAuthCore() {
  const ctx = useContext(AuthCoreContext);
  if (!ctx) throw new Error('useAuthCore must be used inside AuthProvider');
  return ctx;
}

export function useVaultUnread() {
  return useContext(VaultUnreadContext);
}

export function useUnreadMap() {
  const unreadMap = useContext(UnreadContext);
  if (!unreadMap) throw new Error('useUnreadMap must be used inside AuthProvider');
  return unreadMap;
}

export function useMailAlerts() {
  const alerts = useContext(MailAlertsContext);
  if (!alerts) throw new Error('Missing mail alert provider');
  return alerts;
}

export function useAuth(): AuthContextValue {
  const core = useAuthCore();
  const unreadMap = useUnreadMap();
  const alerts = useMailAlerts();
  return useMemo(() => ({ ...core, unreadMap, ...alerts }), [core, unreadMap, alerts]);
}

// Keep this inside the drawer's Suspense boundary. Mount closed so StrictMode's
// effect replay cannot consume and abort the one-shot first page or open two streams.
export function InboxDrawerScope({ children }: { children: React.ReactNode }) {
  const core = useAuthCore();
  const open = Boolean(core.inboxTarget);
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  if (!mounted && !open) return null;
  // After the first open the Sheet owns its exit animation and effect cleanups.
  return (
    <AuthCoreContext.Provider value={mounted ? core : { ...core, inboxTarget: null }}>
      {children}
    </AuthCoreContext.Provider>
  );
}

// Only live subscribers refresh. Coalesce bursts without replaying old mail on mount.
export function useMailRefresh(load: (silent: boolean) => Promise<void>, address?: string, vaultOnly = false) {
  const { subscribeMail } = useAuthCore();
  const queue = useRef<ReturnType<typeof createMailRefresh> | null>(null);
  useEffect(() => {
    if (address === '') return;
    const target = address?.trim().toLowerCase();
    const refresh = createMailRefresh(async () => {
      // Visibility restoration revalidates all live subscribers via onVisible.
      if (!document.hidden) await load(true);
    });
    queue.current = refresh;
    const unsubscribe = subscribeMail((addresses, _, external) => {
      if (document.hidden || (vaultOnly && external) || (target && !matchesMailboxAddress(addresses, target))) return;
      refresh.schedule();
    });
    return () => {
      queue.current = null;
      refresh.dispose();
      unsubscribe();
    };
  }, [subscribeMail, load, address, vaultOnly]);
  return useCallback(() => queue.current?.schedule(), []);
}
