import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAuthCore, useMailRefresh } from '@/context/AuthContext';
import { isSameAliasItem } from '@/lib/aliasReconcile';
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
  const schedule = useMailRefresh(notify);
  const reset = useCallback(() => {
    probe.current?.abort();
    probe.current = null;
    dirty.current = false;
    setAvailable(false);
    setDelayed(false);
  }, []);
  useLayoutEffect(() => {
    latest.current = check;
    if (ready && request.cursors[0] === null) {
      setAvailable(false);
      setDelayed(false);
    }
    // Rejoin the same queue as SSE instead of racing an already queued probe.
    if (ready && dirty.current) schedule();
    return () => {
      if (probe.current) {
        dirty.current = true;
        probe.current.abort();
        probe.current = null;
      }
    };
  }, [check, ready, request, schedule]);
  return { available, delayed, reset };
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
  const resetNews = news.reset;
  const listing = useRef<AbortController | null>(null);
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

  // Cancel before paint during a filter change. The network work itself
  // remains deferred, so rapid navigation still collapses into one fetch.
  useLayoutEffect(() => {
    if (hideDetails && filter.q) return;
    const controller = new AbortController();
    listing.current = controller;
    const { signal } = controller;
    const run = async () => {
      if (signal.aborted) return;
      const cursor = request.cursors.at(-1) ?? null;
      try {
        const data = await api.listInbox(filter, cursor, signal);
        if (signal.aborted) return;
        if (!data.items.length && request.cursors.length > 1) {
          setRequest(prev => prev === request ? { filter, cursors: request.cursors.slice(0, -1) } : prev);
          return;
        }
        if (!cursor) baseline.current = data.items[0];
        const snapshot = { ...data, request, cursors: pinFirst(request.cursors, data), anchor: baseline.current };
        setResult(previous => {
          if (!previous) return snapshot;
          // A shared message can have many recipients. Preserve row identity only
          // when both keys and all display/permission fields still match.
          const current = new Map(previous.items.map(row => [messageKey(row), row]));
          const items = snapshot.items.map(row => {
            const prior = current.get(messageKey(row));
            return prior && isSameAliasItem(prior, row) ? prior : row;
          });
          return { ...snapshot, items };
        });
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
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      listing.current = null;
    };
  }, [request, filter, hideDetails]);

  // Merge concurrent writes and drawer operations into one pinned refresh.
  // No stale list response can overwrite a subsequent filter request.
  const [revision, setRevision] = useState(0);
  const synced = useRef(0);
  const drawerWasOpen = useRef(false);
  useEffect(() => {
    const active = writes.current;
    const invalidate = () => setRevision(n => n + 1);
    const resetScope = () => {
      // A vault move changes which rows and actions are legal. Fence old
      // reads and writes synchronously, before React commits the new scope.
      listing.current?.abort();
      resetNews();
      active.forEach(controller => controller.abort());
      active.clear();
      setBusy(new Set());
      baseline.current = undefined;
      setResult(null);
      setError('');
      setScopeVersion(n => n + 1);
      setRequest(prev => first(prev.filter, true));
    };
    window.addEventListener('yuond:mail-scope', resetScope);
    window.addEventListener('yuond:mail-updated', invalidate);
    window.addEventListener('yuond:mail-flags', invalidate);
    return () => {
      window.removeEventListener('yuond:mail-scope', resetScope);
      window.removeEventListener('yuond:mail-updated', invalidate);
      window.removeEventListener('yuond:mail-flags', invalidate);
      active.forEach(controller => controller.abort());
      active.clear();
    };
  }, [resetNews]);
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
