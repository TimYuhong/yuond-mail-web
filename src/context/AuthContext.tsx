import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '../lib/api';
import { copyText, formatShortTime } from '../lib/format';
import { mailCache } from '../lib/mailCache';
import { fetchLatest, invalidateLatest, resetLatestSession } from '../lib/latestPreview';
import { MAIL_FRESH_MS, matchesMailboxAddress, parseMailListItem, parseServerTimestampMs } from '../lib/mailEvents';
import { createVaultArrivalTracker } from '../lib/vaultArrivals';
import type { VaultUnread } from '../lib/vaultUnread';
import { dsFeedbackToast } from '@/design-system/patterns';
import type {
  MailListItem,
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
  isVaulted?: boolean;
  title: string;
  description: string;
  time: string;
  address?: string;
  color?: string;
  sender?: string;
  subject?: string;
}

// A short-lived preview only. Never put OTPs in notification history.
export interface MailArrival {
  id: string;
  isVaulted?: boolean;
  address: string;
  sender?: string;
  subject?: string;
  otp?: string;
}

type MailListener = (addresses: string[], source?: 'poll') => void;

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

type ArrivalPosition = { order: number; receivedMs: number; messageId: number };

function newestFirst(a: ArrivalPosition, b: ArrivalPosition) {
  return b.order - a.order || b.receivedMs - a.receivedMs || b.messageId - a.messageId;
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

function isFreshMailMessage(msg: MailListItem): boolean {
  return Math.abs(Date.now() - parseServerTimestampMs(msg.received_at)) <= MAIL_FRESH_MS;
}

function extractSenderName(from: string): string {
  const trimmed = from.trim();
  if (!trimmed) return '';
  const bracket = trimmed.match(/^(.*?)<([^<>]+)>/);
  if (bracket) {
    const name = bracket[1].trim().replace(/^"|"$/g, '').trim();
    return name || bracket[2].trim();
  }
  return trimmed.replace(/^"|"$/g, '').trim();
}

function redactOtpFromSubject(subject: string, otp: string): string {
  let masked = otp ? subject.split(otp).join('••••') : subject;
  if (/^\d{4,}$/.test(otp)) {
    const grouped = new RegExp(otp.split('').join('[\\s\\-–—]?'), 'g');
    masked = masked.replace(grouped, '••••');
  }
  // Some senders put the code only in the subject, without a parsed OTP.
  if (/验证码|校验码|动态码|安全码|一次性密码|\b(?:otp|code|passcode)\b/i.test(masked)) {
    masked = masked.replace(/\d(?:[\s\-–—]?\d){3,}/g, '••••');
  }
  return masked;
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

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [booting, setBooting] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [unreadMap, setUnreadMap] = useState<Record<string, UnreadEntry>>({});
  const [vaultUnread, setVaultUnread] = useState<VaultUnread | null>(null);
  const vaultTracker = useRef<ReturnType<typeof createVaultArrivalTracker> | null>(null);
  const [notifications, setNotifications] = useState<(MailNotification & ArrivalPosition)[]>([]);
  const [hideDetails, setHideDetailsState] = useState(readHideDetails);
  const hideDetailsRef = useRef(hideDetails);
  const [desktopNotifyEnabled, setDesktopNotifyEnabledState] = useState(readDesktopNotifyEnabled);
  const [desktopNotifyPermission, setDesktopNotifyPermission] =
    useState<DesktopNotifyPermission>(readDesktopNotifyPermission);
  const desktopNotifyEnabledRef = useRef(desktopNotifyEnabled);
  const seenMessages = useRef(new Set<string>());
  const latestMessageIdRef = useRef<Map<string, number>>(new Map());
  const latestEventByAddressRef = useRef<Map<string, string>>(new Map());
  const activeNotificationsRef = useRef<Set<Notification>>(new Set());
  const notifSeqRef = useRef(0);
  const notificationId = useRef(0);
  const latestArrival = useRef({ order: 0, receivedMs: 0, messageId: 0 });
  const [arrival, setArrival] = useState<MailArrival | null>(null);
  const arrivalId = arrival?.id;
  const dismissArrival = useCallback(() => {
    latestArrival.current = { order: notifSeqRef.current, receivedMs: Infinity, messageId: 0 };
    setArrival(null);
  }, []);
  useEffect(() => {
    if (!arrivalId) return;
    const timer = window.setTimeout(() => {
      setArrival(current => current?.id === arrivalId ? null : current);
    }, 6500);
    return () => window.clearTimeout(timer);
  }, [arrivalId]);
  const copyWithFeedbackRef = useRef<(text: string, label?: string) => Promise<void>>(async () => {});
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
  // Native reconnects reuse the EventSource, so identity alone cannot prove continuity.
  const globalReady = useRef<symbol | null>(null);
  const unreadTimerRef = useRef<number | null>(null);
  const unreadRequest = useRef<{ pending: boolean } | null>(null);
  const authGenRef = useRef(0);
  const [sessionGen, setSessionGen] = useState(0);
  const authenticatedRef = useRef(false);
  const sessionIdentityRef = useRef('');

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
        resetVault();
        mailCache.clearAll();
        inboxPrefetchRef.current?.abort();
        inboxPrefetchRef.current = null;
        setInboxTarget(null);
        setNotifications([]);
        closeActiveNotifications();
        latestMessageIdRef.current.clear();
        latestEventByAddressRef.current.clear();
        seenMessages.current.clear();
        authGenRef.current += 1;
        setSessionGen(authGenRef.current);
      }
      sessionIdentityRef.current = nextIdentity;
      authenticatedRef.current = true;
      setSession(sess);
      setAuthenticated(true);
    },
    [closeActiveNotifications, resetVault]
  );

  const resetSessionState = useCallback(() => {
    authGenRef.current += 1;
    setSessionGen(authGenRef.current);
    authenticatedRef.current = false;
    resetVault();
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
    latestEventByAddressRef.current.clear();
    seenMessages.current.clear();
  }, [closeActiveNotifications, resetVault]);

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

  const publishArrival = useCallback((
    order: number, address: string | undefined, count: number, vaultMessage: MailListItem | null
  ) => {
    const isVaulted = Boolean(vaultMessage);
    const id = `mail-${order}-${++notificationId.current}`;
    const position = {
      order,
      receivedMs: vaultMessage ? parseServerTimestampMs(vaultMessage.received_at) : 0,
      messageId: vaultMessage?.id ?? 0,
    };
    const item = {
      ...position, id, address, isVaulted,
      title: address || '收到新邮件推送',
      description: count > 1 ? `共有 ${count} 个隐私邮箱收到新邮件` : '点击直接打开收件箱查看详情',
      time: formatShortTime(new Date().toISOString()),
      color: 'var(--ds-accent-teal)',
    };
    setNotifications((prev) => [item, ...prev].sort(newestFirst).slice(0, 20));
    // Keep the high-water mark after dismissal or expiry. A delayed lookup may
    // add history, but cannot displace a newer capsule or revive a closed one.
    const previous = latestArrival.current;
    if (newestFirst(position, previous) < 0) {
      latestArrival.current = position;
      const next = address ? { id, address, isVaulted } : null;
      setArrival((current) => order === previous.order && !current ? null : next);
    }
    return id;
  }, []);

  const handleNewMailPreview = useCallback(async (
    addresses: string[],
    order: number,
    eventMessage: MailListItem | null,
    isVaulted = false
  ) => {
    const gen = authGenRef.current;
    const targets = Array.from(
      new Set(addresses.map((addr) => addr.trim()).filter(Boolean))
    );
    const firstAddr = targets[0];
    if (isVaulted && (!firstAddr || !eventMessage)) return;
    const firstKey = firstAddr?.toLowerCase();
    const seen = seenMessages.current;
    const alreadySeen = (addressKey: string, id: number) =>
      seen.has(`${addressKey}:${id}`) || latestMessageIdRef.current.get(addressKey) === id;
    if (targets.length === 1 && eventMessage && alreadySeen(firstKey, eventMessage.id)) return;
    const eventId = publishArrival(order, firstAddr, addresses.length, isVaulted ? eventMessage : null);
    if (targets.length === 0) return;

    const desktopRequested = desktopNotifyEnabledRef.current;
    const desktopAllowed =
      desktopRequested &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted';
    if (desktopRequested && !desktopAllowed) {
      setDesktopNotifyPermission(readDesktopNotifyPermission());
    }
    // Vault callbacks already carry the validated message. Never fall back
    // to a second mailbox lookup for a redacted vault event.
    const eventUsable = eventMessage && (isVaulted || (
      targets.length === 1 &&
      eventMessage.id > 0 &&
      Boolean((eventMessage.from || '').trim()) &&
      isFreshMailMessage(eventMessage)
    )) ? eventMessage : null;

    // Arrival preview is independent of the desktop permission. Only addresses
    // actually handled here are tracked, and the map stays bounded.
    const needed = new Map<string, string>();
    for (const addr of targets.slice(0, desktopAllowed ? 5 : 1)) {
      const key = addr.toLowerCase();
      if (!needed.has(key)) needed.set(key, addr);
    }
    for (const addrKey of needed.keys()) {
      if (isVaulted) continue;
      latestEventByAddressRef.current.set(addrKey, eventId);
      if (latestEventByAddressRef.current.size > 500) {
        const oldestKey = latestEventByAddressRef.current.keys().next().value;
        if (oldestKey !== undefined) latestEventByAddressRef.current.delete(oldestKey);
      }
    }

    for (const [addrKey, addr] of needed) {
      if (!authenticatedRef.current || authGenRef.current !== gen) return;
      if (!isVaulted && latestEventByAddressRef.current.get(addrKey) !== eventId) continue;
      const usedDirectMessage = Boolean(eventUsable && addrKey === firstKey);
      let msg: MailListItem | null = null;
      if (usedDirectMessage) {
        msg = eventUsable;
      } else if (!isVaulted) {
        try {
          msg = await fetchLatest(addr, undefined, gen);
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          msg = null;
        }
      }
      if (!authenticatedRef.current || authGenRef.current !== gen) return;
      if (!msg || !msg.id) continue;

      // Address-only pushes are shown immediately. Retract only this provisional
      // alert once the lookup confirms a duplicate, never a newer mail or a batch.
      if (!usedDirectMessage && alreadySeen(addrKey, msg.id)) {
        if (targets.length === 1) {
          setNotifications((items) => items.filter((item) => item.id !== eventId));
          setArrival((current) => current?.id === eventId ? null : current);
        }
        continue;
      }
      const isCurrentEvent = isVaulted || latestEventByAddressRef.current.get(addrKey) === eventId;
      // A late fetched response for a superseded event is not trustworthy.
      if (!isCurrentEvent && !usedDirectMessage) continue;
      if (!usedDirectMessage && !isFreshMailMessage(msg)) {
        scheduleUnreadRefresh();
        continue;
      }

      const isNewestMessage = msg.id > (latestMessageIdRef.current.get(addrKey) ?? 0);
      if (isNewestMessage) {
        latestMessageIdRef.current.set(addrKey, msg.id);
        if (latestMessageIdRef.current.size > 500) {
          const oldestKey = latestMessageIdRef.current.keys().next().value;
          if (oldestKey !== undefined) latestMessageIdRef.current.delete(oldestKey);
        }
      } else if (!usedDirectMessage) {
        scheduleUnreadRefresh();
        continue;
      }

      seen.add(`${addrKey}:${msg.id}`);
      if (seen.size > 200) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }

      const otp = (msg.otp || '').trim();
      const rawSubject = (msg.subject || '').trim();
      const subject = rawSubject || '(无主题)';
      const safeSubject = redactOtpFromSubject(subject, otp);
      const from = (msg.from || '').trim();
      const sender = redactOtpFromSubject(extractSenderName(from), otp);

      if (addrKey === firstKey) {
        // Safe history is keyed by event id; a superseded direct message may
        // still fill its own record, but never the capsule or a system popup.
        setNotifications((current) =>
          current.map((item) =>
            item.id === eventId
              ? { ...item, sender: sender || undefined, subject: safeSubject || undefined }
              : item
          )
        );
        if (isCurrentEvent && isNewestMessage) {
          // A dismissed, expired or superseded capsule must never be restored.
          setArrival((current) =>
            current && current.id === eventId && current.address.trim().toLowerCase() === addrKey
              ? { ...current, sender: sender || undefined, subject: safeSubject, otp }
              : current
          );
        }
      }

      if (!isCurrentEvent || !isNewestMessage) continue;
      if (!desktopRequested || !desktopNotifyEnabledRef.current) continue;
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
        setDesktopNotifyPermission(readDesktopNotifyPermission());
        continue;
      }
      // Foreground focus keeps only the capsule; never duplicate the system notification.
      if (document.visibilityState === 'visible' && document.hasFocus()) continue;

      const hidden = hideDetailsRef.current;
      const title = hidden ? 'Yuond Mail' : otp ? `验证码 ${otp} · ${addr}` : `新邮件 · ${addr}`;
      const body = hidden ? '收到一封新邮件' : [subject, from].filter(Boolean).join('\n') || '收到一封新邮件';
      try {
        const tag = isVaulted ? `mail-vault-${msg.id}` : `mail-${msg.id}`;
        const notification = new Notification(title, { body, tag });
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
          if (otp && !hidden && !hideDetailsRef.current) void copyWithFeedbackRef.current(otp, '已复制验证码');
          openInboxRef.current(addr, isVaulted);
        };
      } catch {
        // ignore notification construction errors
      }
    }
  }, [publishArrival, scheduleUnreadRefresh]);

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

    let disposed = false;
    let connectedOnce = false;
    let disconnected = false;
    let retryTimer: number | undefined;
    const active = () => !disposed && authenticatedRef.current && authGenRef.current === sessionGen;
    const tracker = createVaultArrivalTracker((address, message, order) => {
      if (!active()) return;
      void handleNewMailPreview([address], order, message, true);
    }, (summary) => {
      if (active()) setVaultUnread(summary);
    }, sessionGen);
    vaultTracker.current = tracker;
    const revalidate = () => {
      if (document.hidden || !active()) return;
      scheduleUnreadRefresh();
      mailListeners.current.forEach((listener) => listener([]));
    };
    const onVisible = (event: Event) => {
      if (document.hidden || !active()) return;
      // Focus alone does not break SSE continuity or invalidate warmed rows.
      if (event.type === 'pageshow' || (event.type === 'visibilitychange' &&
          (!globalReady.current || esRef.current?.readyState !== EventSource.OPEN))) {
        invalidateLatest();
      }
      revalidate();
      void tracker.refreshUnread();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onVisible(event);
    };

    const onReady = () => {
      if (!active()) return;
      globalReady.current ??= Symbol();
      setSseConnected(true);
      // The server does not replay events missed while the stream was down.
      if (disconnected) {
        invalidateLatest();
        revalidate();
        if (connectedOnce) tracker.reconnect(++notifSeqRef.current);
        else void tracker.refreshUnread();
      }
      connectedOnce = true;
      disconnected = false;
    };

    const onMail = (ev: MessageEvent) => {
      if (!active()) return;
      const order = ++notifSeqRef.current;
      setSseConnected(true);
      let addresses: string[] = [];
      let eventMessage: MailListItem | null = null;
      try {
        const parsed: NewMailEvent = JSON.parse(ev.data);
        if (Array.isArray(parsed?.addresses)) {
          addresses = parsed.addresses.filter((a) => typeof a === 'string' && a.trim());
        }
        eventMessage = parseMailListItem(parsed?.message);
      } catch {
        // Without reliable routing data, refresh all open views.
      }
      if (addresses.length) addresses.forEach((address) => invalidateLatest(address));
      else invalidateLatest();
      mailListeners.current.forEach((listener) => listener(addresses));
      scheduleUnreadRefresh();
      void handleNewMailPreview(addresses, order, eventMessage);
    };

    const onVaultChanged = () => {
      if (!active()) return;
      setSseConnected(true);
      tracker.changed(++notifSeqRef.current);
      revalidate();
    };

    const onRevoked = () => {
      if (active()) handleSessionRevoked();
    };

    const connect = () => {
      if (!active() || typeof EventSource === 'undefined') return;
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
      es.addEventListener('revoked', () => {
        if (esRef.current === es) onRevoked();
      });
      es.onerror = () => {
        if (!active() || esRef.current !== es) return;
        invalidateLatest();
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

    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      disposed = true;
      resetLatestSession();
      tracker.dispose();
      vaultTracker.current = null;
      window.clearTimeout(retryTimer);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisible);
      if (unreadTimerRef.current) window.clearTimeout(unreadTimerRef.current);
      unreadTimerRef.current = null;
      globalReady.current = null;
      esRef.current?.close();
      esRef.current = null;
      setSseConnected(false);
    };
  }, [authenticated, sessionGen, handleSessionRevoked, handleNewMailPreview, scheduleUnreadRefresh]);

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
      resetLatestSession();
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
    booting, authenticated, sessionGen, session, sseConnected, dismissArrival, hideDetails, setHideDetails,
    desktopNotifyEnabled, desktopNotifyPermission, setDesktopNotifyEnabled,
    sendTestDesktopNotification, subscribeMail, inboxTarget, openInbox, closeInbox,
    copyWithFeedback, login, logout, refreshUnread, refreshVaultUnread, publishVaultUnread, refreshSession, handleSessionRevoked,
  }), [
    booting, authenticated, sessionGen, session, sseConnected, dismissArrival, hideDetails, setHideDetails,
    desktopNotifyEnabled, desktopNotifyPermission, setDesktopNotifyEnabled,
    sendTestDesktopNotification, subscribeMail, inboxTarget, openInbox, closeInbox,
    copyWithFeedback, login, logout, refreshUnread, refreshVaultUnread, publishVaultUnread, refreshSession, handleSessionRevoked,
  ]);
  const alerts = useMemo(() => ({ notifications, arrival }), [notifications, arrival]);

  return (
    <AuthCoreContext.Provider value={core}>
      <UnreadContext.Provider value={unreadMap}>
        <VaultUnreadContext.Provider value={vaultUnread}>
          <MailAlertsContext.Provider value={alerts}>{children}</MailAlertsContext.Provider>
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
