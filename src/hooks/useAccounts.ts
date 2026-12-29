import { useCallback, useEffect, useRef, useState } from 'react';
import { reconcileAliasItems } from '../lib/aliasReconcile';
import { toast } from 'sonner';
import { api } from '../lib/api';
import type { Account, DomainEntry } from '../lib/types';

function message(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

// 手动刷新和变更回调共用入口。请求期间的多次刷新合并为下一轮，
// 主号和域名各自排队，慢域名不阻塞主号更新。
function createLoader<T>(
  signal: AbortSignal,
  fetchData: () => Promise<T>,
  onStart: () => void,
  onSuccess: (data: T) => void,
  onError: (error: unknown) => void,
  onFinish: () => void
) {
  let running: Promise<void> | null = null;
  let queued = false;

  async function run() {
    onStart();
    do {
      queued = false;
      try {
        const data = await fetchData();
        if (!signal.aborted && !queued) onSuccess(data);
      } catch (error) {
        if (!signal.aborted && !queued) onError(error);
      }
    } while (queued && !signal.aborted);
    running = null;
    if (!signal.aborted) onFinish();
  }

  return () => {
    if (running) queued = true;
    else running = run();
    return running;
  };
}

export function useAccounts() {
  const [initial] = useState(() => api.peekDirectory());
  const [accounts, setAccounts] = useState<Account[]>(initial.accounts ?? []);
  const [domains, setDomains] = useState<DomainEntry[]>(initial.domains?.domains ?? []);
  const [mailHost, setMailHost] = useState(initial.domains?.mail_host ?? '');
  const [loading, setLoading] = useState(!initial.accounts);
  const [listBusy, setListBusy] = useState(!initial.accounts);
  const [domainsBusy, setDomainsBusy] = useState(!initial.domains);
  const [helperAvailable, setHelperAvailable] = useState<boolean | null>(
    typeof initial.domains?.helper_available === 'boolean' ? initial.domains.helper_available : null
  );
  const [domainState, setDomainState] = useState<'loading' | 'ready' | 'failed'>(initial.domains ? 'ready' : 'loading');
  const [listError, setListError] = useState<string | null>(null);
  const [domainsError, setDomainsError] = useState<string | null>(null);
  const [syncingIds, setSyncingIds] = useState<ReadonlySet<number>>(() => new Set());
  const actions = useRef<{
    refresh: () => Promise<void>;
    sync: (account: Account) => Promise<boolean>;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const syncing = new Set<number>();
    let timer: number | undefined;

    const loadAccounts = createLoader(
      signal,
      () => api.listAccounts(signal),
      () => setListBusy(true),
      (list) => {
        setAccounts(previous => reconcileAliasItems(previous, list));
        setListError(null);
      },
      (error) => setListError(message(error, '加载主号失败')),
      () => {
        setLoading(false);
        setListBusy(false);
      }
    );
    const loadDomains = createLoader(
      signal,
      () => api.listDomains(signal),
      () => setDomainsBusy(true),
      (data) => {
        setDomains(data.domains);
        setMailHost(data.mail_host || '');
        setHelperAvailable(typeof data.helper_available === 'boolean' ? data.helper_available : null);
        setDomainsError(null);
        setDomainState('ready');
      },
      (error) => {
        setHelperAvailable(null);
        setDomainsError(message(error, '加载域名失败'));
        setDomainState('failed');
      },
      () => setDomainsBusy(false)
    );

    async function refresh() {
      api.invalidateDirectory();
      await Promise.all([loadAccounts(), loadDomains()]);
    }

    async function sync({ id }: Account): Promise<boolean> {
      if (signal.aborted || syncing.has(id)) return false;
      syncing.add(id);
      setSyncingIds(new Set(syncing));
      try {
        await api.syncAccount(id, signal);
        if (signal.aborted) return false;
        toast.success('同步请求已提交');
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void refresh(), 600);
        return true;
      } catch (error) {
        if (!signal.aborted) toast.error(message(error, '提交同步请求失败'));
        return false;
      } finally {
        syncing.delete(id);
        if (!signal.aborted) setSyncingIds(new Set(syncing));
      }
    }

    actions.current = { refresh, sync };
    // A write or session change can invalidate entries between render and commit.
    const current = api.peekDirectory();
    if (!initial.accounts || initial.accounts !== current.accounts) void loadAccounts();
    if (!initial.domains || initial.domains !== current.domains) void loadDomains();
    return () => {
      actions.current = null;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [initial]);

  const refresh = useCallback(async () => {
    await actions.current?.refresh();
  }, []);
  const sync = useCallback(async (account: Account): Promise<boolean> => {
    return actions.current?.sync(account) ?? false;
  }, []);

  return {
    accounts, domains, mailHost, helperAvailable, loading, refreshing: listBusy || domainsBusy,
    listError, domainsError, domainState, refresh, sync, syncingIds,
  };
}
