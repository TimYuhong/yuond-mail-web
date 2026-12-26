import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthCore } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { parseMailListItem } from '@/lib/mailEvents';
import { normalizeMailAddress } from '@/lib/mailCache';
import type { MailListItem } from '@/lib/types';

const HIT_DEBOUNCE_MS = 100;

type FetchMode = 'initial' | 'manual' | 'hit' | 'silent';

type LatestState = {
  key: string;
  message: MailListItem | null;
  loading: boolean;
  error: string | null;
};

export function useLatestMail(address: string, aliasId: number) {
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

  const [state, setState] = useState<LatestState>(() => ({
    key: targetKey,
    message: null,
    loading: validTarget,
    error: invalidError,
  }));

  const refreshRef = useRef<(() => void) | null>(null);
  const refresh = useCallback(() => {
    refreshRef.current?.();
  }, []);

  useEffect(() => {
    if (!validTarget) {
      refreshRef.current = null;
      return undefined;
    }

    let active = true;
    let seq = 0;
    let controller: AbortController | null = null;
    let activeMode: FetchMode | null = null;
    let hitTimer: number | null = null;

    const run = async (mode: FetchMode) => {
      if (mode === 'silent' && (controller || hitTimer !== null)) return;
      if (mode === 'manual' && activeMode !== null && activeMode !== 'silent') return;

      if (hitTimer !== null) {
        window.clearTimeout(hitTimer);
        hitTimer = null;
      }
      controller?.abort();
      controller = new AbortController();
      activeMode = mode;
      const requestController = controller;
      const requestSeq = ++seq;

      if (mode !== 'silent') {
        setState({ key: targetKey, message: null, loading: true, error: null });
      }

      try {
        const response = await api.listMessages(targetAddress, {
          limit: 1,
          signal: requestController.signal,
        });
        if (!active || requestController.signal.aborted || requestSeq !== seq) return;
        if (!response || typeof response.address !== 'string' || !Array.isArray(response.messages)) {
          throw new Error('最新来信响应异常，已隐藏预览');
        }
        if (normalizeMailAddress(response.address) !== normalizedAddress) {
          throw new Error('来信地址不匹配，已隐藏预览');
        }
        if (response.alias_id !== aliasId) {
          throw new Error('邮箱标识不匹配，已隐藏预览');
        }

        let nextMessage: MailListItem | null = null;
        if (response.messages.length > 0) {
          nextMessage = parseMailListItem(response.messages[0]);
          if (!nextMessage) throw new Error('最新来信消息无效，已隐藏预览');
        }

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
          activeMode = null;
        }
      }
    };

    const invalidateAndSchedule = () => {
      // Drop the old OTP immediately; coalesce arrival bursts into one refresh.
      setState((prev) =>
        prev.key === targetKey && prev.message === null && prev.error === null && prev.loading
          ? prev
          : { key: targetKey, message: null, loading: true, error: null }
      );
      controller?.abort();
      controller = null;
      activeMode = null;
      ++seq;
      if (hitTimer !== null) window.clearTimeout(hitTimer);
      hitTimer = window.setTimeout(() => {
        hitTimer = null;
        void run('hit');
      }, HIT_DEBOUNCE_MS);
    };

    refreshRef.current = () => void run('manual');

    const unsubscribe = subscribeMail((addresses, source) => {
      if (
        addresses.length > 0 &&
        !addresses.some((addr) => normalizeMailAddress(addr) === normalizedAddress)
      ) {
        return;
      }
      if (source === 'poll') {
        void run('silent');
        return;
      }
      if (addresses.length > 0) {
        invalidateAndSchedule();
        return;
      }
      // Focus, visibility, reconnect and SSE recovery revalidate quietly in place.
      void run('silent');
    });

    void run('initial');

    return () => {
      active = false;
      refreshRef.current = null;
      unsubscribe();
      if (hitTimer !== null) window.clearTimeout(hitTimer);
      controller?.abort();
      ++seq;
    };
  }, [validTarget, targetKey, targetAddress, normalizedAddress, aliasId, subscribeMail]);

  const current = state.key === targetKey
    ? state
    : { key: targetKey, message: null, loading: validTarget, error: invalidError };

  return {
    message: current.message,
    loading: current.loading,
    error: current.error,
    refresh,
    sseConnected,
  };
}
