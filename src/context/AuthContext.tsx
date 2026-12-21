import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '../lib/api';
import { copyText, formatShortTime } from '../lib/format';
import { dsFeedbackToast } from '@/design-system/patterns';
import type { NewMailEvent, SessionInfo, UnreadEntry } from '../lib/types';

export interface InboxTarget {
  address: string;
  isVaulted?: boolean;
}

export interface MailNotification {
  id: string;
  title: string;
  description: string;
  time: string;
  address?: string;
  color?: string;
}

interface AuthContextValue {
  booting: boolean;
  authenticated: boolean;
  session: SessionInfo | null;
  sseConnected: boolean;
  unreadMap: Record<string, UnreadEntry>;
  notifications: MailNotification[];
  lastMailEvent: NewMailEvent | null;
  mailEventTick: number;
  inboxTarget: InboxTarget | null;
  openInbox: (address: string, isVaulted?: boolean) => void;
  closeInbox: () => void;
  copyWithFeedback: (text: string, label?: string) => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUnread: () => Promise<void>;
  refreshSession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [booting, setBooting] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [unreadMap, setUnreadMap] = useState<Record<string, UnreadEntry>>({});
  const [notifications, setNotifications] = useState<MailNotification[]>([]);
  const [lastMailEvent, setLastMailEvent] = useState<NewMailEvent | null>(null);
  const [mailEventTick, setMailEventTick] = useState(0);
  const [inboxTarget, setInboxTarget] = useState<InboxTarget | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const unreadTimerRef = useRef<number | null>(null);
  const notifSeqRef = useRef(0);
  const authGenRef = useRef(0);

  const resetSessionState = useCallback(() => {
    authGenRef.current += 1;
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
    setLastMailEvent(null);
    setMailEventTick(0);
  }, []);

  const refreshUnread = useCallback(async () => {
    const gen = authGenRef.current;
    try {
      const summary = await api.getUnreadSummary();
      if (gen !== authGenRef.current) return;
      setUnreadMap(summary);
    } catch {
      // ignore transient errors
    }
  }, []);

  const scheduleUnreadRefresh = useCallback(() => {
    if (unreadTimerRef.current) window.clearTimeout(unreadTimerRef.current);
    unreadTimerRef.current = window.setTimeout(() => {
      refreshUnread();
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
    setSession(sess);
    setAuthenticated(true);
  }, []);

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
        setSession(sess);
        setAuthenticated(true);
        refreshUnread();
      } catch {
        if (!active || gen !== authGenRef.current) return;
        setAuthenticated(false);
      } finally {
        if (active) setBooting(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshUnread, resetSessionState]);

  useEffect(() => {
    if (!authenticated) {
      if (esRef.current) {
        esRef.current.close();
        esRef.current = null;
      }
      setSseConnected(false);
      return;
    }

    const es = new EventSource(api.getEventsUrl(), { withCredentials: true });
    esRef.current = es;

    es.addEventListener('ready', () => {
      setSseConnected(true);
    });

    es.addEventListener('new_mail', (ev: MessageEvent) => {
      setSseConnected(true);
      let data: NewMailEvent = { type: 'new_mail' };
      try {
        data = JSON.parse(ev.data) as NewMailEvent;
      } catch {
        // fallback
      }
      setLastMailEvent(data);
      setMailEventTick((t) => t + 1);
      const firstAddr = data.addresses?.[0];
      const count = data.addresses?.length || 0;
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
    });

    es.addEventListener('revoked', () => {
      resetSessionState();
      toast.error('登录会话已失效，请重新登录');
    });

    es.onerror = () => {
      setSseConnected(false);
    };

    const onFocus = () => {
      refreshUnread();
    };
    window.addEventListener('focus', onFocus);

    return () => {
      window.removeEventListener('focus', onFocus);
      if (unreadTimerRef.current) window.clearTimeout(unreadTimerRef.current);
      es.close();
      esRef.current = null;
      setSseConnected(false);
    };
  }, [authenticated, refreshUnread, resetSessionState, scheduleUnreadRefresh]);

  const login = useCallback(
    async (username: string, password: string) => {
      const sess = await api.login(username, password);
      setSession(sess);
      setAuthenticated(true);
      refreshUnread();
    },
    [refreshUnread]
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    resetSessionState();
  }, [resetSessionState]);

  const openInbox = useCallback((address: string, isVaulted = false) => {
    setInboxTarget({ address, isVaulted });
  }, []);

  const closeInbox = useCallback(() => {
    setInboxTarget(null);
    if (authenticated) refreshUnread();
  }, [authenticated, refreshUnread]);

  return (
    <AuthContext.Provider
      value={{
        booting,
        authenticated,
        session,
        sseConnected,
        unreadMap,
        notifications,
        lastMailEvent,
        mailEventTick,
        inboxTarget,
        openInbox,
        closeInbox,
        copyWithFeedback,
        login,
        logout,
        refreshUnread,
        refreshSession,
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
