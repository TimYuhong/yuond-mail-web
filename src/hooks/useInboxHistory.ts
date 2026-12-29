import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAuthCore, useMailRefresh } from '@/context/AuthContext';
import { api, ApiError } from '@/lib/api';
import {
  allMail, historyQuery, messageKey, newerThan, pinFirst,
  type HistoryPage, type InboxFilter, type InboxItem,
} from '@/lib/inboxHistory';

interface Request {
  filter: InboxFilter;
  cursors: (string | null)[];
  debounce?: boolean;
  quiet?: boolean;
}

interface Result extends HistoryPage {
  request: Request;
  cursors: Request['cursors'];
  anchor?: InboxItem;
}

function first(filter: InboxFilter, debounce = false): Request {
  return { filter, cursors: [null], debounce };
}

// Compare a single matching header with the original top of the list. This
// runs through the existing SSE / fallback-poll subscription, never per alias.
function useNewMail(result: Result | null, request: Request) {
  const [available, setAvailable] = useState(false);
  const [delayed, setDelayed] = useState(false);
  const dirty = useRef(false);
  const probe = useRef<AbortController | null>(null);
  const ready = result?.request === request;
  const anchor = result?.anchor;
  const after = result?.cursors[0];
  const filter = request.filter;
  const check = useCallback(async () => {
    if (!ready || document.hidden) { dirty.current = true; return; }
    dirty.current = false;
    probe.current?.abort();
    const controller = new AbortController();
    probe.current = controller;
    try {
      const page = await api.listInbox(filter, null, controller.signal, 1, after);
      if (controller.signal.aborted) return;
      setAvailable(newerThan(page.items[0], anchor));
      setDelayed(false);
    } catch {
      if (!controller.signal.aborted) setDelayed(true);
    } finally {
      if (probe.current === controller) probe.current = null;
    }
  }, [filter, anchor, ready, after]);
  // Keep the subscription (including a queued burst) alive across page loads.
  const latest = useRef(check);
  const notify = useCallback(() => latest.current(), []);
  useMailRefresh(notify);
  useLayoutEffect(() => {
    latest.current = check;
    if (ready && request.cursors[0] === null) {
      setAvailable(false);
      setDelayed(false);
    }
    if (ready && dirty.current) void check();
    return () => {
      if (probe.current) {
        dirty.current = true;
        probe.current.abort();
        probe.current = null;
      }
    };
  }, [check, ready, request]);
  return { available, delayed };
}

export function useInboxHistory() {
  const { hideDetails, inboxTarget, refreshUnread, refreshVaultUnread } = useAuthCore();
  const [request, setRequest] = useState<Request>(() => first(allMail));
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(new Set<string>());
  const [scopeVersion, setScopeVersion] = useState(0);
  const writes = useRef(new Map<string, AbortController>());
  const baseline = useRef<InboxItem | undefined>(undefined);
  const filter = request.filter;
  const pending = result?.request !== request && !error;
  const news = useNewMail(result, request);
  const modify = (change: Partial<InboxFilter>, debounce = false) => {
    setError('');
    setRequest(prev => first({ ...prev.filter, ...change }, debounce));
  };
  const reload = () => modify({});

  useLayoutEffect(() => {
    if (hideDetails && filter.q) {
      setError('');
      setRequest(first({ ...filter, q: '' }));
    }
  }, [hideDetails, filter]);

  useEffect(() => {
    if (hideDetails && filter.q) return;
    const controller = new AbortController();
    const { signal } = controller;
    const run = async () => {
      const cursor = request.cursors.at(-1) ?? null;
      try {
        const data = await api.listInbox(filter, cursor, signal);
        if (signal.aborted) return;
        if (!data.items.length && request.cursors.length > 1) {
          setRequest({ filter, cursors: request.cursors.slice(0, -1) });
          return;
        }
        if (!cursor) baseline.current = data.items[0];
        setResult({ ...data, request, cursors: pinFirst(request.cursors, data), anchor: baseline.current });
        setError('');
      } catch (err) {
        if (signal.aborted) return;
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 401 || status === 403 || status === 404 || status === 409) setResult(null);
        setError(status === 404 ? '邮件服务尚未启用历史收件箱' : status === 403 ? '无权查看收件箱' :
          status === 400 || status === 422 ? '筛选或分页已失效，请回到最新邮件' : '暂时无法加载邮件，请重试');
      }
    };
    const timer = window.setTimeout(run, request.debounce ? 200 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [request, filter, hideDetails]);

  // Merge concurrent writes and drawer operations into one pinned refresh.
  // No stale list response can overwrite a subsequent filter request.
  const [revision, setRevision] = useState(0);
  const synced = useRef(0);
  const drawerWasOpen = useRef(false);
  useEffect(() => {
    const invalidate = () => setRevision(n => n + 1);
    const resetScope = () => {
      baseline.current = undefined;
      setResult(null);
      setError('');
      setScopeVersion(n => n + 1);
      setRequest(prev => first(prev.filter));
    };
    window.addEventListener('yuond:mail-scope', resetScope);
    window.addEventListener('yuond:mail-updated', invalidate);
    window.addEventListener('yuond:mail-flags', invalidate);
    const active = writes.current;
    return () => {
      window.removeEventListener('yuond:mail-scope', resetScope);
      window.removeEventListener('yuond:mail-updated', invalidate);
      window.removeEventListener('yuond:mail-flags', invalidate);
      active.forEach(controller => controller.abort());
      active.clear();
    };
  }, []);
  useEffect(() => {
    if (drawerWasOpen.current && !inboxTarget) setRevision(n => n + 1);
    drawerWasOpen.current = Boolean(inboxTarget);
  }, [inboxTarget]);
  useEffect(() => {
    if (!result || inboxTarget || pending || error || busy.size || synced.current === revision) return;
    const timer = window.setTimeout(() => {
      synced.current = revision;
      setRequest(prev => prev === result.request ? { filter, cursors: result.cursors, quiet: true } : prev);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [result, inboxTarget, pending, error, busy, revision, filter]);

  const toggle = useCallback(async (item: InboxItem) => {
    const key = messageKey(item);
    if (writes.current.has(key)) return;
    const controller = new AbortController();
    writes.current.set(key, controller);
    setBusy(new Set(writes.current.keys()));
    try {
      if (item.unread) await api.markMessageRead(item.id, item.address, controller.signal);
      else await api.markMessageUnread(item.id, item.address, controller.signal);
      if (controller.signal.aborted) return;
      setResult(prev => {
        // A filtered page is replaced as a unit so the next delivery fills
        // the gap without briefly showing an item with the wrong flag.
        if (!prev || prev.request.filter.state !== 'all') return prev;
        const items = prev.items.map(row => messageKey(row) === key ? { ...row, unread: !item.unread } : row);
        return { ...prev, items };
      });
      void (item.is_vaulted ? refreshVaultUnread() : refreshUnread());
    } catch {
      if (!controller.signal.aborted) toast.error('更新已读状态失败，请重试');
    } finally {
      if (!controller.signal.aborted) {
        writes.current.delete(key);
        setBusy(new Set(writes.current.keys()));
      }
    }
  }, [refreshUnread, refreshVaultUnread]);

  function turn(direction: -1 | 1) {
    if (!result || pending || error || busy.size) return;
    if (direction === 1 && result.next_cursor) {
      setRequest({ filter, cursors: [...result.cursors, result.next_cursor] });
    } else if (direction === -1 && result.cursors.length > 1) {
      setRequest({ filter, cursors: result.cursors.slice(0, -1) });
    }
  }

  return {
    result, pending, switching: pending && !request.quiet, error, news, busy, filter, toggle,
    scopeVersion, modify, reload, turn,
    retry: () => { setError(''); setRequest({ ...request, debounce: false }); },
    transitionKey: result && historyQuery(result.request.filter, result.cursors.at(-1) ?? null),
  };
}
