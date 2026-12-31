import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAuthCore, useMailRefresh } from '@/context/AuthContext';
import { isSameAliasItem } from '@/lib/aliasReconcile';
import { invalidateLatest } from '@/lib/latestPreview';
import { mailCache } from '@/lib/mailCache';
import { api, ApiError } from '@/lib/api';
import {
  adjacentCursors, allMail, boundaryMail, historyQuery, messageKey, newerThan, pinFirst, readHistoryPage, resumeMail,
  inboxBookmarks, type InboxBookmark, type HistoryPage, type InboxFilter, type InboxItem, type MailDirection,
} from '@/lib/inboxHistory';

interface Request {
  filter: InboxFilter;
  cursors: (string | null)[];
  debounce?: boolean;
  quiet?: boolean;
  resume?: InboxBookmark;
  step?: { direction: MailDirection; pivot: InboxItem; focus: boolean };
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
  // While off-route SSE did not reach this list. Recheck above its pin once.
  const dirty = useRef(Boolean(request.resume && request.cursors[0]));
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
      const page = await readHistoryPage(controller.signal, signal => api.listInbox(filter, null, signal, 1, after));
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
  const { hideDetails, inboxSessionKey, inboxTarget, refreshUnread, refreshVaultUnread } = useAuthCore();
  const [request, setRequest] = useState<Request>(() => {
    const resume = !hideDetails && inboxBookmarks.get(inboxSessionKey);
    return resume ? { filter: resume.filter, cursors: resume.cursors, resume } : first(allMail);
  });
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [selected, select] = useState<InboxItem | null>(null);
  const [busy, setBusy] = useState(new Set<string>());
  const [scopeVersion, setScopeVersion] = useState(0);
  const writes = useRef(new Map<string, AbortController>());
  const baseline = useRef<InboxItem | undefined>(undefined);
  const filter = request.filter;
  const pending = result?.request !== request && !error;
  const crossing = pending ? request.step : undefined;
  const news = useNewMail(result, request);
  const resetNews = news.reset;
  const listing = useRef<AbortController | null>(null);
  const [revision, setRevision] = useState(0);
  const latestRevision = useRef(0);
  const synced = useRef(0);
  const invalidate = useCallback(() => setRevision(++latestRevision.current), []);
  // The old page remains usable until both its replacement and the exact
  // delivery are available. An explicit selection supersedes that navigation.
  const rollback = crossing && result?.request;
  const choose = useCallback((item: InboxItem | null) => {
    if (rollback) {
      listing.current?.abort();
      setRequest(rollback);
    }
    select(item);
  }, [rollback]);
  const modify = (change: Partial<InboxFilter>, debounce = false) => {
    setError('');
    select(null);
    setRequest(prev => first({ ...prev.filter, ...change }, debounce));
  };
  const reload = () => modify({});

  useLayoutEffect(() => {
    if (hideDetails) select(null);
    if (hideDetails && (crossing || request.resume) && pending) {
      setRequest(first({ ...filter, q: '' }));
      return;
    }
    if (hideDetails && filter.q) {
      setError('');
      setRequest(first({ ...filter, q: '' }));
    }
  }, [hideDetails, filter, request, crossing, pending]);

  // Cancel before paint during a filter change. The network work itself
  // remains deferred, so rapid navigation still collapses into one fetch.
  useLayoutEffect(() => {
    // A rollback points at the already validated page. It needs no refetch.
    if (request === result?.request || (hideDetails && (filter.q || request.step || request.resume))) return;
    const controller = new AbortController();
    listing.current = controller;
    const { signal } = controller;
    const run = async () => {
      if (signal.aborted) return;
      const cursor = request.cursors.at(-1) ?? null;
      try {
        const data = await readHistoryPage(signal, child =>
          api.inboxNavigation.take(inboxSessionKey, filter, cursor, child) ?? api.listInbox(filter, cursor, child));
        if (signal.aborted) return;
        // A flag change or deletion can finish while a background page is
        // in flight. Retain the newer rows and let the queued revision refresh
        // them once, without resurrecting an unread or deleted message.
        if (request.quiet && latestRevision.current !== synced.current) {
          setResult(previous => previous && { ...previous, request });
          return;
        }
        if (request.step && result) {
          const { direction, pivot } = request.step;
          const neighbour = boundaryMail(data.items, pivot, direction);
          if (!neighbour) {
            // Concurrent deletion (or unread churn) removed the expected edge.
            setRequest(result.request);
            if (direction === 1 && !data.items.length) {
              setResult(prev => prev && { ...prev, next_cursor: null });
            }
            toast.info(direction === 1 ? '已是最后一封' : '已是第一封');
            return;
          }
          select(neighbour);
        }
        if (!data.items.length && request.cursors.length > 1) {
          setRequest(prev => prev === request ? { filter, cursors: request.cursors.slice(0, -1), quiet: request.quiet } : prev);
          return;
        }
        if (request.resume) select(resumeMail(data.items, request.resume.delivery));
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
        if (status === 401 || status === 403 || status === 404 || status === 409) {
          setResult(null);
        } else if ((request.step || request.quiet) && result) {
          setRequest(result.request);
          toast.error(status === 400 || status === 422 ? '分页已失效，请返回列表刷新' :
            request.quiet ? '列表更新失败，请刷新' :
            err instanceof DOMException && err.name === 'TimeoutError' ? '翻页超时，请重试' : '翻页失败，请重试');
          return;
        }
        select(null);
        setError(status === 404 ? '邮件服务尚未启用历史收件箱' : status === 403 ? '无权查看收件箱' :
          status === 400 || status === 422 ? '筛选或分页已失效，请回到最新邮件' : '暂时无法加载邮件，请重试');
      }
    };
    // Let layout cleanups cancel a superseded request without spending an
    // extra timer turn before accepting an already-arrived navigation read.
    let timer: number | undefined;
    if (request.debounce) timer = window.setTimeout(run, 200);
    else queueMicrotask(run);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      listing.current = null;
    };
  }, [request, filter, hideDetails]);

  // Merge concurrent writes and drawer operations into one pinned refresh.
  // No stale list response can overwrite a subsequent filter request.
  const drawerAddress = useRef<string | undefined>(undefined);
  useEffect(() => {
    const active = writes.current;
    const onMutation = () => {
      // The drawer may delete or clear a message already absent from the unread list.
      const address = drawerAddress.current;
      if (address) select(prev => prev?.address === address ? null : prev);
      invalidate();
    };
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
      select(null);
      setError('');
      setScopeVersion(n => n + 1);
      setRequest(prev => first(prev.filter, true));
    };
    window.addEventListener('yuond:mail-scope', resetScope);
    window.addEventListener('yuond:mail-updated', onMutation);
    window.addEventListener('yuond:mail-flags', invalidate);
    return () => {
      window.removeEventListener('yuond:mail-scope', resetScope);
      window.removeEventListener('yuond:mail-updated', onMutation);
      window.removeEventListener('yuond:mail-flags', invalidate);
      active.forEach(controller => controller.abort());
      active.clear();
    };
  }, [resetNews, invalidate]);
  useEffect(() => {
    if (drawerAddress.current && !inboxTarget) invalidate();
    drawerAddress.current = inboxTarget?.address;
  }, [inboxTarget, invalidate]);
  useEffect(() => {
    if (!result || inboxTarget || pending || error || busy.size || synced.current === revision) return;
    const timer = window.setTimeout(() => {
      synced.current = revision;
      setRequest(prev => prev === result.request ? { filter, cursors: result.cursors, quiet: true } : prev);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [result, inboxTarget, pending, error, busy, revision, filter]);

  // A clicked message may leave the unread filter during quiet reconciliation.
  // Keep the validated letter open, without pinning an out-of-scope row in the list.
  const current = selected && result && !hideDetails && !error
    ? result.items.find(item => messageKey(item) === messageKey(selected) &&
        item.address === selected.address && item.is_vaulted === selected.is_vaulted)
      ?? (filter.state !== 'all' && selected.unread !== (filter.state === 'unread') ? selected : null)
    : null;

  const write = useCallback(async (item: InboxItem, action: 'read' | 'unread' | 'delete') => {
    const key = messageKey(item);
    if (writes.current.has(key) || writes.current.has('history')) return;
    const controller = new AbortController();
    writes.current.set(key, controller);
    setBusy(new Set(writes.current.keys()));
    try {
      if (action === 'delete') {
        await api.deleteMessage(item.id, item.address);
        mailCache.invalidateMessage(item.address, item.id);
        invalidateLatest(item.address);
      } else if (action === 'read') {
        await api.markMessageRead(item.id, item.address, controller.signal);
      } else {
        await api.markMessageUnread(item.id, item.address, controller.signal);
      }
      if (controller.signal.aborted) return;
      const unread = action === 'unread';
      select(prev => !prev || messageKey(prev) !== key ? prev :
        action === 'delete' ? null : { ...prev, unread });
      setResult(prev => {
        if (prev && action === 'delete') {
          return { ...prev, items: prev.items.filter(row => messageKey(row) !== key) };
        }
        // Commit the flag immediately even on a filtered page. A quick A → B → A
        // must not send another read while the pinned refresh is still queued.
        if (!prev) return prev;
        const items = prev.items.map(row => messageKey(row) === key ? { ...row, unread } : row);
        return { ...prev, items };
      });
      void (item.is_vaulted ? refreshVaultUnread() : refreshUnread());
      if (action === 'delete') toast.success('已删除邮件');
    } catch (err) {
      if (controller.signal.aborted) return;
      if (action === 'delete') throw err;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        toast.error('更新已读状态失败，请重试');
        return;
      }
      // The write may already have committed before a disconnect. Read
      // back the pinned page and counts without overriding a newer action.
      invalidate();
      void (item.is_vaulted ? refreshVaultUnread() : refreshUnread());
      toast.info('已读状态暂未确认，正在重新读取');
    } finally {
      if (!controller.signal.aborted) {
        writes.current.delete(key);
        setBusy(new Set(writes.current.keys()));
      }
    }
  }, [refreshUnread, refreshVaultUnread, invalidate]);

  // A read on page N includes earlier pages, but never follows a newer SSE head.
  const markHistory = async (firstCursor: string, notices: string[]) => {
    if (!firstCursor || result?.cursors[0] !== firstCursor || result.request.filter !== filter ||
        error || writes.current.size || filter.state === 'read') {
      throw new Error('邮件范围已变化，请关闭后重试');
    }
    const controller = new AbortController();
    writes.current.set('history', controller);
    setBusy(new Set(['history']));
    try {
      const response = await api.markHistoryRead(filter, firstCursor, notices, controller.signal);
      if (controller.signal.aborted) return;
      // Keep a reader open. A fresh pinned snapshot reconciles concurrent writes.
      select(prev => prev?.unread ? { ...prev, unread: false } : prev);
      setResult(prev => prev?.request.filter === filter && prev.cursors[0] === firstCursor
        ? { ...prev, items: prev.items.map(row => row.unread ? { ...row, unread: false } : row) }
        : prev);
      // Do not unwind an empty unread list one page at a time.
      if (filter.state === 'unread') setRequest(first(filter));
      return response;
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 404) throw new Error('当前服务尚不支持批量已读，请先升级后端');
      throw new Error('未能确认已读结果，正在刷新列表，请稍后重试');
    } finally {
      if (!controller.signal.aborted) {
        writes.current.delete('history');
        setBusy(new Set(writes.current.keys()));
        invalidate();
        void refreshUnread();
        void refreshVaultUnread();
      }
    }
  };

  const toggle = useCallback((item: InboxItem) => write(item, item.unread ? 'read' : 'unread'), [write]);

  function turn(direction: MailDirection, pivot?: InboxItem, focus = false) {
    if (!result || error || (pending && !request.quiet) || (!pivot && busy.size)) return;
    const cursors = adjacentCursors(result.cursors, result.next_cursor, direction);
    if (!cursors) return;
    if (!pivot) select(null);
    // Do not lose an already scheduled flag reconciliation if a rapid
    // boundary step interrupts its fetch and later rolls back.
    if (pending && request.quiet) invalidate();
    setRequest({ filter, cursors, step: pivot ? { direction, pivot, focus } : undefined });
  }

  const remember = useCallback((top: number) => {
    if (hideDetails || error) {
      inboxBookmarks.delete(inboxSessionKey);
      return;
    }
    if (pending && request.resume) return;
    const stable = result && (result.request === request || crossing || request.quiet);
    const delivery = current && !current.unread ? {
      id: current.id, alias_id: current.alias_id, account_id: current.account_id, is_vaulted: current.is_vaulted,
    } : undefined;
    inboxBookmarks.set(inboxSessionKey, {
      filter, cursors: stable ? result.cursors : request.cursors,
      top: stable ? top : 0, delivery: stable ? delivery : undefined,
    });
  }, [inboxSessionKey, hideDetails, filter, result, current, request, error, pending, crossing]);

  return {
    result, pending, crossing: crossing?.direction, switching: pending && !request.quiet && !crossing, error, news, busy, filter, toggle,
    scopeVersion, modify, reload, turn, current, select: choose, write, markHistory, remember,
    retry: () => { setError(''); setRequest({ ...request, debounce: false }); },
    transitionKey: result && historyQuery(result.request.filter, result.cursors.at(-1) ?? null),
  };
}
