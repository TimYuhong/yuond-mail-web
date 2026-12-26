import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '../lib/api';
import { copyText, formatShortTime } from '../lib/format';
import { mailCache } from '../lib/mailCache';
import { matchesMailboxAddress } from '../lib/mailEvents';
import { dsFeedbackToast } from '@/design-system/patterns';
import type {
  MailListItem,
  MailListResponse,
  NewMailEvent,
  SessionInfo,
  UnreadEntry,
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
  takeFirstPage?: () => InboxListPrefetch | undefined;
  hasContinuousGlobalSse?: () => boolean;
}

export interface MailNotification {
  id: string;
  title: string;
  description: string;
  time: string;
  address?: string;
  color?: string;
}

// A short-lived preview only. Never put OTPs in notification history.
export interface MailArrival {
  id: string;
  address: string;
  sender?: string;
  subject?: string;
  otp?: string;
}

type MailListener = (addresses: string[], source?: 'poll') => void;

type DesktopNotifyPermission = NotificationPermission | 'unsupported';

const DESKTOP_NOTIFY_STORAGE_KEY = 'yuond_desktop_notify_enabled';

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

function parseServerTimestampMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return NaN;
  const iso = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const hasTz = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(iso);
  return new Date(hasTz ? iso : `${iso}+08:00`).getTime();
}

interface AuthContextValue {
  booting: boolean;
  authenticated: boolean;
  sessionGen: number;
  session: SessionInfo | null;
  sseConnected: boolean;
  unreadMap: Record<string, UnreadEntry>;
  notifications: MailNotification[];
  arrival: MailArrival | null;
  dismissArrival: () => void;
  desktopNotifyEnabled: boolean;
  desktopNotifyPermission: DesktopNotifyPermission;
  setDesktopNotifyEnabled: (enabled: boolean) => Promise<void>;
  sendTestDesktopNotification: () => Promise<void>;
  subscribeMail: (listener: MailListener) => () => void;
  inboxTarget: InboxTarget | null;
  openInbox: (address: string, isVaulted?: boolean) => void;
  closeInbox: () => void;
  copyWithFeedback: (text: string, label?: string) => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUnread: () => Promise<void>;
  refreshSession: () => Promise<void>;
  handleSessionRevoked: () => void;
}

type AuthCore = Omit<AuthContextValue, 'unreadMap' | 'notifications' | 'arrival'>;
type MailAlerts = Pick<AuthContextValue, 'notifications' | 'arrival'>;

const AuthCoreContext = createContext<AuthCore | null>(null);
const UnreadContext = createContext<AuthContextValue['unreadMap'] | null>(null);
const MailAlertsContext = createContext<MailAlerts | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [booting, setBooting] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [unreadMap, setUnreadMap] = useState<Record<string, UnreadEntry>>({});
  const [notifications, setNotifications] = useState<MailNotification[]>([]);
  const [desktopNotifyEnabled, setDesktopNotifyEnabledState] = useState(readDesktopNotifyEnabled);
  const [desktopNotifyPermission, setDesktopNotifyPermission] =
    useState<DesktopNotifyPermission>(readDesktopNotifyPermission);
  const desktopNotifyEnabledRef = useRef(desktopNotifyEnabled);
  const desktopNotifySeenRef = useRef<Set<number>>(new Set());
  const latestMessageIdRef = useRef<Map<string, number>>(new Map());
  const activeNotificationsRef = useRef<Set<Notification>>(new Set());
  const [arrival, setArrival] = useState<MailArrival | null>(null);
  const arrivalId = arrival?.id;
  const dismissArrival = useCallback(() => setArrival(null), []);
  useEffect(() => {
    if (!arrivalId) return;
    const timer = window.setTimeout(() => {
      setArrival(current => current?.id === arrivalId ? null : current);
    }, 6500);
    return () => window.clearTimeout(timer);
  }, [arrivalId]);
  const copyWithFeedbackRef = useRef<(text: string, label?: string) => Promise<void>>(async () => {});
  const openInboxRef = useRef<(address: string, isVaulted?: boolean) => void>(() => {});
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
  // Native reconnects reuse the EventSource, so identity alone cannot prove continuity.
  const globalReady = useRef<symbol | null>(null);
  const unreadTimerRef = useRef<number | null>(null);
  const unreadRequest = useRef<{ pending: boolean } | null>(null);
  const notifSeqRef = useRef(0);
  const authGenRef = useRef(0);
  const [sessionGen, setSessionGen] = useState(0);
  const authenticatedRef = useRef(false);
  const sessionIdentityRef = useRef('');

  const closeActiveNotifications = useCallback(() => {
    activeNotificationsRef.current.forEach((notification) => {
      try {
        notification.close();
      } catch {
        // ignore close errors
      }
    });
    activeNotificationsRef.current.clear();
    setArrival(null);
  }, []);

  const applySession = useCallback(
    (sess: SessionInfo) => {
      const nextIdentity = `${sess.admin?.id ?? ''}:${sess.admin?.username ?? ''}`;
      if (sessionIdentityRef.current && sessionIdentityRef.current !== nextIdentity) {
        mailCache.clearAll();
        inboxPrefetchRef.current?.abort();
        inboxPrefetchRef.current = null;
        setInboxTarget(null);
        setNotifications([]);
        closeActiveNotifications();
        latestMessageIdRef.current.clear();
        desktopNotifySeenRef.current.clear();
        authGenRef.current += 1;
        setSessionGen(authGenRef.current);
      }
      sessionIdentityRef.current = nextIdentity;
      authenticatedRef.current = true;
      setSession(sess);
      setAuthenticated(true);
    },
    [closeActiveNotifications]
  );

  const resetSessionState = useCallback(() => {
    authGenRef.current += 1;
    setSessionGen(authGenRef.current);
    authenticatedRef.current = false;
    sessionIdentityRef.current = '';
    inboxPrefetchRef.current?.abort();
    inboxPrefetchRef.current = null;
    api.resetSession();
    unreadRequest.current = null;
    if (unreadTimerRef.current) {
      window.clearTimeout(unreadTimerRef.current);
      unreadTimerRef.current = null;
    }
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
    latestMessageIdRef.current.clear();
    desktopNotifySeenRef.current.clear();
  }, [closeActiveNotifications]);

  useEffect(() => {
    return () => {
      inboxPrefetchRef.current?.abort();
      inboxPrefetchRef.current = null;
      closeActiveNotifications();
    };
  }, [closeActiveNotifications]);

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
        closeActiveNotifications();
      }
    };
    syncPermission();
    window.addEventListener('focus', syncPermission);
    document.addEventListener('visibilitychange', syncPermission);
    return () => {
      window.removeEventListener('focus', syncPermission);
      document.removeEventListener('visibilitychange', syncPermission);
    };
  }, [closeActiveNotifications]);

  const applyDesktopNotifyEnabled = useCallback(
    (enabled: boolean) => {
      if (!enabled) closeActiveNotifications();
      desktopNotifyEnabledRef.current = enabled;
      setDesktopNotifyEnabledState(enabled);
      persistDesktopNotifyEnabled(enabled);
    },
    [closeActiveNotifications]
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

  const refreshUnread = useCallback(async () => {
    if (!authenticatedRef.current) return;
    if (unreadTimerRef.current !== null) {
      window.clearTimeout(unreadTimerRef.current);
      unreadTimerRef.current = null;
    }
    if (unreadRequest.current) {
      unreadRequest.current.pending = true;
      return;
    }
    const gen = authGenRef.current;
    const request = { pending: false };
    unreadRequest.current = request;
    do {
      request.pending = false;
      try {
        const summary = await api.getUnreadSummary();
        if (
          unreadRequest.current === request &&
          authenticatedRef.current &&
          gen === authGenRef.current
        ) {
          setUnreadMap(summary);
        }
      } catch (error) {
        if (
          unreadRequest.current === request &&
          authenticatedRef.current &&
          gen === authGenRef.current
        ) {
          console.warn('未读统计刷新失败', error);
        }
      }
      if (
        unreadRequest.current !== request ||
        !authenticatedRef.current ||
        gen !== authGenRef.current
      ) {
        return;
      }
    } while (request.pending);
    unreadRequest.current = null;
  }, []);

  const scheduleUnreadRefresh = useCallback(() => {
    if (!authenticatedRef.current) return;
    if (unreadTimerRef.current !== null) return;
    unreadTimerRef.current = window.setTimeout(() => {
      unreadTimerRef.current = null;
      if (authenticatedRef.current) {
        void refreshUnread();
      }
    }, 180);
  }, [refreshUnread]);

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
  copyWithFeedbackRef.current = copyWithFeedback;

  const notifyDesktopNewMail = useCallback(async (addresses: string[], eventId: string) => {
    if (!desktopNotifyEnabledRef.current) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
      setDesktopNotifyPermission(readDesktopNotifyPermission());
      return;
    }
    const gen = authGenRef.current;
    const targets = Array.from(
      new Set(addresses.map((addr) => addr.trim()).filter(Boolean))
    ).slice(0, 5);
    if (targets.length === 0) return;

    for (const addr of targets) {
      let msg: MailListItem | null = null;
      try {
        const res = await api.listMessages(addr, 1);
        if (res.address?.trim().toLowerCase() !== addr.toLowerCase()) continue;
        msg = res.messages?.[0] || null;
      } catch {
        msg = null;
      }
      if (!authenticatedRef.current || authGenRef.current !== gen || !desktopNotifyEnabledRef.current) {
        return;
      }
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
        setDesktopNotifyPermission(readDesktopNotifyPermission());
        return;
      }
      if (!msg || !msg.id) continue;

      const addrKey = addr.toLowerCase();
      const prevLatestId = latestMessageIdRef.current.get(addrKey) ?? 0;
      if (msg.id > prevLatestId) {
        latestMessageIdRef.current.set(addrKey, msg.id);
        if (latestMessageIdRef.current.size > 500) {
          const oldestKey = latestMessageIdRef.current.keys().next().value;
          if (oldestKey !== undefined) latestMessageIdRef.current.delete(oldestKey);
        }
      }

      const rawReceivedAt = (msg.received_at || '').trim();
      const receivedAtMs = rawReceivedAt ? parseServerTimestampMs(rawReceivedAt) : NaN;
      const isRecent =
        Number.isFinite(receivedAtMs) &&
        Math.abs(Date.now() - receivedAtMs) <= 5 * 60 * 1000;
      if (msg.id <= prevLatestId || !isRecent) {
        scheduleUnreadRefresh();
        continue;
      }

      const seen = desktopNotifySeenRef.current;
      if (seen.has(msg.id)) continue;
      seen.add(msg.id);
      if (seen.size > 200) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }

      const otp = (msg.otp || '').trim();
      const subject = (msg.subject || '(无主题)').trim();
      const from = (msg.from || '').trim();
      // Enrich only the current event with its existing, permission-gated summary.
      // Do not let a late response restore a dismissed or superseded capsule.
      if (addr === targets[0] && document.visibilityState === 'visible') {
        const sender = from.split('<', 1)[0].trim().replace(/^"|"$/g, '');
        setArrival(current => current?.id === eventId && current.address === addr
          ? { ...current, sender, subject, otp }
          : current);
      }
      if (document.visibilityState === 'visible' && document.hasFocus()) continue;
      const title = otp ? `验证码 ${otp} · ${addr}` : `新邮件 · ${addr}`;
      const body = [subject, from].filter(Boolean).join('\n') || '收到一封新邮件';

      try {
        const notification = new Notification(title, { body, tag: `mail-${msg.id}` });
        activeNotificationsRef.current.add(notification);
        notification.onclose = () => {
          activeNotificationsRef.current.delete(notification);
        };
        notification.onclick = () => {
          activeNotificationsRef.current.delete(notification);
          notification.close();
          if (
            !authenticatedRef.current ||
            authGenRef.current !== gen ||
            !desktopNotifyEnabledRef.current ||
            typeof Notification === 'undefined' ||
            Notification.permission !== 'granted'
          ) {
            return;
          }
          window.focus();
          if (otp) void copyWithFeedbackRef.current(otp, '已复制验证码');
          openInboxRef.current(addr);
        };
      } catch {
        // ignore notification construction errors
      }
    }
  }, [scheduleUnreadRefresh]);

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
        refreshUnread();
      } catch {
        if (!active || gen !== authGenRef.current) return;
        authenticatedRef.current = false;
        setAuthenticated(false);
      } finally {
        if (active) setBooting(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [applySession, refreshUnread, resetSessionState]);

  useEffect(() => {
    if (!authenticated) {
      if (esRef.current) {
        esRef.current.close();
        esRef.current = null;
      }
      setSseConnected(false);
      return;
    }

    let disconnected = false;
    let retryTimer: number | undefined;
    const revalidate = () => {
      if (document.hidden || !authenticatedRef.current) return;
      scheduleUnreadRefresh();
      mailListeners.current.forEach((listener) => listener([]));
    };

    const onReady = () => {
      if (!authenticatedRef.current) return;
      globalReady.current ??= Symbol();
      setSseConnected(true);
      // The server does not replay events missed while the stream was down.
      if (disconnected) revalidate();
      disconnected = false;
    };

    const onMail = (ev: MessageEvent) => {
      if (!authenticatedRef.current) return;
      setSseConnected(true);
      let addresses: string[] = [];
      try {
        const parsed: NewMailEvent = JSON.parse(ev.data);
        if (Array.isArray(parsed?.addresses)) {
          addresses = parsed.addresses.filter((a) => typeof a === 'string' && a.trim());
        }
      } catch {
        // Without reliable routing data, refresh all open views.
      }
      mailListeners.current.forEach((listener) => listener(addresses));
      const firstAddr = addresses[0]?.trim();
      const count = addresses.length;
      const item: MailNotification = {
        id: `mail-${++notifSeqRef.current}`,
        title: firstAddr || '收到新邮件推送',
        description:
          count > 1 ? `共有 ${count} 个隐私邮箱收到新邮件` : '点击直接打开收件箱查看详情',
        time: formatShortTime(new Date().toISOString()),
        address: firstAddr,
        color: 'var(--ds-accent-teal)',
      };
      setNotifications((prev) => [item, ...prev].slice(0, 20));
      setArrival(firstAddr ? { id: item.id, address: firstAddr } : null);
      scheduleUnreadRefresh();
      if (addresses.length > 0) {
        void notifyDesktopNewMail(addresses, item.id);
      }
    };

    const onVaultChanged = () => {
      if (!authenticatedRef.current) return;
      setSseConnected(true);
      revalidate();
    };

    const onRevoked = () => {
      handleSessionRevoked();
    };

    const connect = () => {
      if (typeof EventSource === 'undefined') return;
      const es = new EventSource(api.getEventsUrl(), { withCredentials: true });
      esRef.current = es;
      es.addEventListener('ready', () => {
        if (esRef.current === es) onReady();
      });
      es.addEventListener('new_mail', onMail);
      es.addEventListener('vault_changed', onVaultChanged);
      es.addEventListener('revoked', onRevoked);
      es.onerror = () => {
        if (esRef.current !== es) return;
        globalReady.current = null;
        disconnected = true;
        setSseConnected(false);
        // CONNECTING retries natively. CLOSED requires a new EventSource.
        if (es.readyState === EventSource.CLOSED) {
          retryTimer = window.setTimeout(connect, 5000);
        }
      };
    };
    connect();

    window.addEventListener('focus', revalidate);
    document.addEventListener('visibilitychange', revalidate);

    return () => {
      window.clearTimeout(retryTimer);
      window.removeEventListener('focus', revalidate);
      document.removeEventListener('visibilitychange', revalidate);
      if (unreadTimerRef.current) window.clearTimeout(unreadTimerRef.current);
      unreadTimerRef.current = null;
      globalReady.current = null;
      esRef.current?.close();
      esRef.current = null;
      setSseConnected(false);
    };
  }, [authenticated, handleSessionRevoked, notifyDesktopNewMail, scheduleUnreadRefresh]);

  useEffect(() => {
    if (!authenticated || sseConnected) return;
    const inboxTimer = window.setInterval(() => {
      if (!document.hidden) mailListeners.current.forEach((listener) => listener([], 'poll'));
    }, 5000);
    const unreadTimer = window.setInterval(() => {
      if (!document.hidden) scheduleUnreadRefresh();
    }, 10000);
    return () => {
      window.clearInterval(inboxTimer);
      window.clearInterval(unreadTimer);
    };
  }, [authenticated, sseConnected, scheduleUnreadRefresh]);

  const login = useCallback(
    async (username: string, password: string) => {
      mailCache.clearAll();
      const gen = authGenRef.current;
      const sess = await api.login(username, password);
      if (gen !== authGenRef.current) return;
      applySession(sess);
      refreshUnread();
    },
    [applySession, refreshUnread]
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

  const openInbox = useCallback((address: string, isVaulted = false) => {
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
    setInboxTarget({ address, isVaulted, takeFirstPage, hasContinuousGlobalSse });
  }, [subscribeMail]);
  openInboxRef.current = openInbox;

  const closeInbox = useCallback(() => {
    inboxPrefetchRef.current?.abort();
    inboxPrefetchRef.current = null;
    setInboxTarget(null);
    if (authenticated && !inboxTarget?.isVaulted) scheduleUnreadRefresh();
  }, [authenticated, inboxTarget, scheduleUnreadRefresh]);

  const core = useMemo<AuthCore>(() => ({
    booting, authenticated, sessionGen, session, sseConnected, dismissArrival,
    desktopNotifyEnabled, desktopNotifyPermission, setDesktopNotifyEnabled,
    sendTestDesktopNotification, subscribeMail, inboxTarget, openInbox, closeInbox,
    copyWithFeedback, login, logout, refreshUnread, refreshSession, handleSessionRevoked,
  }), [
    booting, authenticated, sessionGen, session, sseConnected, dismissArrival,
    desktopNotifyEnabled, desktopNotifyPermission, setDesktopNotifyEnabled,
    sendTestDesktopNotification, subscribeMail, inboxTarget, openInbox, closeInbox,
    copyWithFeedback, login, logout, refreshUnread, refreshSession, handleSessionRevoked,
  ]);
  const alerts = useMemo(() => ({ notifications, arrival }), [notifications, arrival]);

  return (
    <AuthCoreContext.Provider value={core}>
      <UnreadContext.Provider value={unreadMap}>
        <MailAlertsContext.Provider value={alerts}>{children}</MailAlertsContext.Provider>
      </UnreadContext.Provider>
    </AuthCoreContext.Provider>
  );
}

export function useAuthCore() {
  const ctx = useContext(AuthCoreContext);
  if (!ctx) throw new Error('useAuthCore must be used inside AuthProvider');
  return ctx;
}

export function useUnreadMap() {
  const unreadMap = useContext(UnreadContext);
  if (!unreadMap) throw new Error('useUnreadMap must be used inside AuthProvider');
  return unreadMap;
}

export function useAuth(): AuthContextValue {
  const core = useAuthCore();
  const unreadMap = useUnreadMap();
  const alerts = useContext(MailAlertsContext);
  if (!alerts) throw new Error('useAuth must be used inside AuthProvider');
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
export function useMailRefresh(load: (silent: boolean) => Promise<void>, address?: string) {
  const { subscribeMail } = useAuthCore();
  useEffect(() => {
    if (address === '') return;
    const target = address?.trim().toLowerCase();
    let timer: number | undefined;
    let pending = false;
    let active = true;
    const unsubscribe = subscribeMail((addresses) => {
      if (target && addresses.length && !addresses.some((a) => a.trim().toLowerCase() === target)) return;
      pending = true;
      if (timer !== undefined) return;
      timer = window.setTimeout(async () => {
        while (active && pending) {
          pending = false;
          await load(true);
        }
        timer = undefined;
      }, 100);
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribeMail, load, address]);
}
