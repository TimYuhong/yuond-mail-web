import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useAuthCore } from '@/context/AuthContext';
import { fetchLatest, invalidateLatest, latestNeedsRevalidation, peekLatest } from '@/lib/latestPreview';
import { normalizeMailAddress } from '@/lib/mailCache';
import type { MailListItem } from '@/lib/types';

type FetchMode = 'manual' | 'hit' | 'silent' | 'vault';

type LatestState = {
  key: string;
  message: MailListItem | null;
  loading: boolean;
  error: string | null;
};

export function useLatestMail(address: string, aliasId: number, vaulted = false) {
  const { subscribeMail, sseConnected, sessionGen } = useAuthCore();
  const targetAddress = address.trim();
  const normalizedAddress = normalizeMailAddress(address);
  const validTarget = normalizedAddress.length > 0 && Number.isInteger(aliasId) && aliasId > 0;
  const targetKey = `${sessionGen}:${aliasId}:${normalizedAddress}`;
  const invalidError = validTarget
    ? null
    : targetAddress
      ? '邮箱标识无效，无法读取最新来信'
      : '邮箱地址无效，无法读取最新来信';

  const initialState = useCallback((): LatestState => {
    const message = validTarget ? peekLatest(targetAddress, aliasId, sessionGen) : null;
    return { key: targetKey, message, loading: validTarget && !message, error: invalidError };
  }, [validTarget, targetAddress, aliasId, sessionGen, targetKey, invalidError]);
  const [state, setState] = useState(initialState);
  const committed = useRef(state);
  useLayoutEffect(() => {
    committed.current = state;
  }, [state]);

  const refreshRef = useRef<((mode: FetchMode) => void) | null>(null);
  const refresh = useCallback((reason: 'manual' | 'drawer' = 'manual') => {
    refreshRef.current?.(reason === 'manual' ? 'manual' : 'hit');
  }, []);

  useLayoutEffect(() => {
    if (!validTarget) {
      refreshRef.current = null;
      return undefined;
    }

    let active = true;
    let seq = 0;
    let controller: AbortController | null = null;

    const run = async (mode: FetchMode) => {
      const previousController = controller;
      if (mode === 'manual') invalidateLatest(targetAddress);
      controller = new AbortController();
      const requestController = controller;
      const requestSeq = ++seq;

      if (mode === 'vault') {
        setState((prev) => prev.key === targetKey && prev.message?.otp
          ? { ...prev, message: { ...prev.message, otp: '' } }
          : prev);
      } else if (mode === 'manual' || mode === 'hit') {
        setState({ key: targetKey, message: null, loading: true, error: null });
      }

      try {
        // Join first so repeated focus events cannot cancel the last consumer.
        const pending = fetchLatest(targetAddress, aliasId, sessionGen, requestController.signal);
        previousController?.abort();
        const nextMessage = await pending;
        if (!active || requestController.signal.aborted || requestSeq !== seq) return;

        setState((prev) => {
          if (
            prev.key === targetKey &&
            prev.error === null &&
            !prev.loading &&
            prev.message?.id === nextMessage?.id &&
            prev.message?.otp === nextMessage?.otp &&
            prev.message?.from === nextMessage?.from &&
            prev.message?.subject === nextMessage?.subject &&
            prev.message?.received_at === nextMessage?.received_at
          ) {
            return prev;
          }
          return { key: targetKey, message: nextMessage, loading: false, error: null };
        });
      } catch (err) {
        if (!active || requestController.signal.aborted || requestSeq !== seq) return;
        const error =
          err instanceof Error && err.message.trim() ? err.message.trim() : '加载最新来信失败';
        setState((prev) =>
          prev.key === targetKey && prev.message === null && prev.error === error && !prev.loading
            ? prev
            : { key: targetKey, message: null, loading: false, error }
        );
      } finally {
        if (controller === requestController) {
          controller = null;
        }
      }
    };

    let burstTimer: number | undefined;
    let burstMode: 'vault' | 'hit' = 'vault';
    const schedulePush = (mode: 'vault' | 'hit') => {
      // Hide a superseded code synchronously, but combine nearby invalidations.
      ++seq;
      controller?.abort();
      controller = null;
      if (mode === 'hit') {
        burstMode = 'hit';
        setState({ key: targetKey, message: null, loading: true, error: null });
      } else {
        setState(prev => prev.message?.otp
          ? { ...prev, message: { ...prev.message, otp: '' } }
          : prev);
      }
      if (burstTimer !== undefined) return;
      burstTimer = window.setTimeout(() => {
        burstTimer = undefined;
        void run(burstMode);
        burstMode = 'vault';
      }, 65);
    };
    refreshRef.current = mode => {
      window.clearTimeout(burstTimer);
      burstTimer = undefined;
      return run(mode);
    };

    const unsubscribe = subscribeMail((addresses, source) => {
      if (
        addresses.length > 0 &&
        !addresses.some((addr) => normalizeMailAddress(addr) === normalizedAddress)
      ) {
        return;
      }
      if (source === 'poll') {
        if (!controller && burstTimer === undefined) void run('silent');
        return;
      }
      if (addresses.length) {
        schedulePush('hit');
        return;
      }
      // Focus can preserve a warm entry. A hidden vault change can evict it.
      const cached = peekLatest(targetAddress, aliasId, sessionGen);
      if (cached && !latestNeedsRevalidation(targetAddress, aliasId, sessionGen)) {
        controller?.abort();
        controller = null;
        if (committed.current.message !== cached) {
          setState({ key: targetKey, message: cached, loading: false, error: null });
        }
        return;
      }
      const changed = !cached || cached.id !== committed.current.message?.id ||
        cached.otp !== committed.current.message?.otp;
      if (changed && vaulted) schedulePush('vault');
      else if (!controller && burstTimer === undefined) void run('silent');
    });

    // A prefetch may have completed or been invalidated between render and commit.
    const snapshot = initialState();
    const previous = committed.current;
    if (previous.key !== targetKey || previous.message !== snapshot.message || previous.loading !== snapshot.loading) {
      setState(snapshot);
    }
    if (!snapshot.message || latestNeedsRevalidation(targetAddress, aliasId, sessionGen)) {
      void run('silent');
    }

    return () => {
      active = false;
      window.clearTimeout(burstTimer);
      refreshRef.current = null;
      unsubscribe();
      controller?.abort();
      ++seq;
    };
  }, [validTarget, targetKey, targetAddress, normalizedAddress, aliasId, sessionGen, subscribeMail, initialState, vaulted]);

  const current = state.key === targetKey ? state : initialState();

  return {
    message: current.message,
    loading: current.loading,
    error: current.error,
    refresh,
    sseConnected,
  };
}
