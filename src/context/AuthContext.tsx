import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '../lib/api';
import { copyText, formatShortTime } from '../lib/format';
import { mailCache } from '../lib/mailCache';
import { dsFeedbackToast } from '@/design-system/patterns';
import type { MailListResponse, NewMailEvent, SessionInfo, UnreadEntry } from '../lib/types';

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
}

export interface MailNotification {
  id: string;
  title: string;
  description: string;
  time: string;
  address?: string;
  color?: string;
}

type MailListener = (addresses: string[]) => void;

interface AuthContextValue {
  booting: boolean;
  authenticated: boolean;
  sessionGen: number;
  session: SessionInfo | null;
  sseConnected: boolean;
  unreadMap: Record<string, UnreadEntry>;
  notifications: MailNotification[];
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

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [booting, setBooting] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [unreadMap, setUnreadMap] = useState<Record<string, UnreadEntry>>({});
  const [notifications, setNotifications] = useState<MailNotification[]>([]);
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
  const unreadTimerRef = useRef<number | null>(null);
  const unreadRequest = useRef<{ pending: boolean } | null>(null);
  const notifSeqRef = useRef(0);
  const authGenRef = useRef(0);
  const [sessionGen, setSessionGen] = useState(0);
  const authenticatedRef = useRef(false);
  const sessionIdentityRef = useRef('');

  const applySession = useCallback((sess: SessionInfo) => {
    const nextIdentity = `${sess.admin?.id ?? ''}:${sess.admin?.username ?? ''}`;
    if (sessionIdentityRef.current && sessionIdentityRef.current !== nextIdentity) {
      mailCache.clearAll();
      inboxPrefetchRef.current?.abort();
      inboxPrefetchRef.current = null;
      setInboxTarget(null);
      authGenRef.current += 1;
      setSessionGen(authGenRef.current);
    }
    sessionIdentityRef.current = nextIdentity;
    authenticatedRef.current = true;
    setSession(sess);
    setAuthenticated(true);
  }, []);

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
  }, []);

  useEffect(() => {
    return () => {
      inboxPrefetchRef.current?.abort();
      inboxPrefetchRef.current = null;
    };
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
      const firstAddr = addresses[0];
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
      scheduleUnreadRefresh();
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
      es.addEventListener('ready', onReady);
      es.addEventListener('new_mail', onMail);
      es.addEventListener('vault_changed', onVaultChanged);
      es.addEventListener('revoked', onRevoked);
      es.onerror = () => {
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
      esRef.current?.close();
      esRef.current = null;
      setSseConnected(false);
    };
  }, [authenticated, handleSessionRevoked, scheduleUnreadRefresh]);

  useEffect(() => {
    if (!authenticated || sseConnected) return;
    const inboxTimer = window.setInterval(() => {
      if (!document.hidden) mailListeners.current.forEach((listener) => listener([]));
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
    const controller = new AbortController();
    const startedAt = performance.now();
    const response = api.listMessages(address, { limit: INBOX_PAGE_SIZE, signal: controller.signal });
    // The drawer handles the original rejection. Closing before mount may leave it unclaimed.
    void response.catch(() => {});
    let pending: InboxListPrefetch | undefined = { startedAt, controller, response };
    const takeFirstPage = () => {
      const first = pending;
      pending = undefined;
      return first?.controller.signal.aborted ? undefined : first;
    };
    inboxPrefetchRef.current = controller;
    setInboxTarget({ address, isVaulted, takeFirstPage });
  }, []);

  const closeInbox = useCallback(() => {
    inboxPrefetchRef.current?.abort();
    inboxPrefetchRef.current = null;
    setInboxTarget(null);
    if (authenticated && !inboxTarget?.isVaulted) scheduleUnreadRefresh();
  }, [authenticated, inboxTarget, scheduleUnreadRefresh]);

  return (
    <AuthContext.Provider
      value={{
        booting,
        authenticated,
        sessionGen,
        session,
        sseConnected,
        unreadMap,
        notifications,
        subscribeMail,
        inboxTarget,
        openInbox,
        closeInbox,
        copyWithFeedback,
        login,
        logout,
        refreshUnread,
        refreshSession,
        handleSessionRevoked,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

// Only live subscribers refresh. Coalesce bursts without replaying old mail on mount.
export function useMailRefresh(load: (silent: boolean) => Promise<void>, address?: string) {
  const { subscribeMail } = useAuth();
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
