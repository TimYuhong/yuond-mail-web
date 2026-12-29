import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { toast } from 'sonner';
import { useIntentPreloader } from '../lib/routePreload';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ModalComponent = ComponentType<any>;
type ModalLoaders = Record<string, () => Promise<ModalComponent>>;

type LoadedMap<TLoaders extends ModalLoaders> = {
  [K in keyof TLoaders]?: Awaited<ReturnType<TLoaders[K]>>;
};

export function useLazyModals<TLoaders extends ModalLoaders>(
  loaders: TLoaders,
  options?: { blocked?: boolean; slowDelayMs?: number }
) {
  type ModalKey = keyof TLoaders & string;

  const intent = useIntentPreloader();
  const [loaded, setLoaded] = useState<LoadedMap<TLoaders>>({});
  const [openKey, setOpenKey] = useState<ModalKey | null>(null);
  const [slowTrigger, setSlowTrigger] = useState<string | null>(null);

  const loadersRef = useRef(loaders);
  loadersRef.current = loaders;
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const openKeyRef = useRef(openKey);
  openKeyRef.current = openKey;
  const blockedRef = useRef(Boolean(options?.blocked));
  blockedRef.current = Boolean(options?.blocked);

  const pending = useRef<{ key: ModalKey; cancel: () => void } | null>(null);
  const mountedRef = useRef(true);
  const slowDelayMs = options?.slowDelayMs ?? 180;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pending.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (options?.blocked) pending.current?.cancel();
  }, [options?.blocked]);

  const open = useCallback(
    async (
      key: ModalKey,
      trigger: string,
      opts?: { beforeOpen?: () => void; toastOnSlow?: boolean }
    ) => {
      if (!mountedRef.current || pending.current || openKeyRef.current !== null || blockedRef.current) {
        return;
      }
      if (loadedRef.current[key]) {
        opts?.beforeOpen?.();
        openKeyRef.current = key;
        setOpenKey(key);
        return;
      }

      // Cancel this opening only. The shared import can finish and stay warm
      // for the next trigger, without running the previous beforeOpen callback.
      let finish!: () => void;
      const cancelled = new Promise<null>(resolve => { finish = () => resolve(null); });
      const request = { key, cancel: () => {
        if (pending.current !== request) return;
        pending.current = null;
        finish();
      } };
      pending.current = request;
      const escape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
        event.preventDefault();
        request.cancel();
      };
      window.addEventListener('keydown', escape);
      let toastId: number | string | undefined;
      const notify = () => {
        if (pending.current !== request) return;
        toastId = toast.loading('正在加载窗口…', {
          cancel: { label: '取消', onClick: request.cancel },
        });
      };
      const timer = window.setTimeout(() => {
        if (pending.current !== request) return;
        setSlowTrigger(trigger);
        if (opts?.toastOnSlow) notify();
      }, slowDelayMs);
      // A button already shows progress for most triggers. Offer touch users
      // a cancel action too if a cold chunk is still pending on a slow network.
      const delay = opts?.toastOnSlow ? undefined : window.setTimeout(notify, 3000);

      try {
        const Component = await Promise.race([loadersRef.current[key](), cancelled]);
        if (!Component || pending.current !== request || blockedRef.current || openKeyRef.current !== null) return;
        opts?.beforeOpen?.();
        const nextLoaded = { ...loadedRef.current, [key]: Component };
        loadedRef.current = nextLoaded;
        setLoaded(nextLoaded);
        openKeyRef.current = key;
        setOpenKey(key);
      } catch {
        if (pending.current !== request) return;
        toast.error(navigator.onLine === false ? '网络已断开，恢复连接后请重新打开窗口' : '窗口加载失败，请重新打开');
      } finally {
        window.removeEventListener('keydown', escape);
        window.clearTimeout(timer);
        window.clearTimeout(delay);
        if (toastId !== undefined) toast.dismiss(toastId);
        if (pending.current === request) pending.current = null;
        if (mountedRef.current) {
          setSlowTrigger((current) => (current === trigger ? null : current));
        }
      }
    },
    [slowDelayMs]
  );

  const onOpenChange = useCallback((key: ModalKey, nextOpen: boolean) => {
    if (!nextOpen && pending.current?.key === key) pending.current.cancel();
    setOpenKey((current) => {
      const next = nextOpen ? key : current === key ? null : current;
      openKeyRef.current = next;
      return next;
    });
  }, []);

  const isBusy = useCallback(() => pending.current !== null || openKeyRef.current !== null, []);

  return { preload: intent.bind, loaded, openKey, slowTrigger, open, onOpenChange, isBusy };
}
