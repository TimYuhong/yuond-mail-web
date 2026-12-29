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

  const loadingKeyRef = useRef<ModalKey | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const toastIdRef = useRef<string | number | null>(null);
  const mountedRef = useRef(true);
  const slowDelayMs = options?.slowDelayMs ?? 180;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      if (toastIdRef.current !== null) {
        toast.dismiss(toastIdRef.current);
        toastIdRef.current = null;
      }
      loadingKeyRef.current = null;
    };
  }, []);

  const open = useCallback(
    async (
      key: ModalKey,
      trigger: string,
      opts?: { beforeOpen?: () => void; toastOnSlow?: boolean }
    ) => {
      if (loadingKeyRef.current !== null || openKeyRef.current !== null || blockedRef.current) {
        return;
      }
      if (loadedRef.current[key]) {
        opts?.beforeOpen?.();
        openKeyRef.current = key;
        setOpenKey(key);
        return;
      }

      loadingKeyRef.current = key;
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        if (!mountedRef.current || loadingKeyRef.current !== key) return;
        setSlowTrigger(trigger);
        if (opts?.toastOnSlow) {
          toastIdRef.current = toast.loading('正在加载窗口…');
        }
      }, slowDelayMs);

      try {
        const Component = await loadersRef.current[key]();
        if (!mountedRef.current || blockedRef.current || openKeyRef.current !== null) return;
        opts?.beforeOpen?.();
        const nextLoaded = { ...loadedRef.current, [key]: Component };
        loadedRef.current = nextLoaded;
        setLoaded(nextLoaded);
        openKeyRef.current = key;
        setOpenKey(key);
      } catch {
        if (!mountedRef.current) return;
        toast.error('弹窗加载失败，请重试');
      } finally {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
        if (toastIdRef.current !== null) {
          toast.dismiss(toastIdRef.current);
          toastIdRef.current = null;
        }
        if (loadingKeyRef.current === key) {
          loadingKeyRef.current = null;
        }
        if (mountedRef.current) {
          setSlowTrigger((current) => (current === trigger ? null : current));
        }
      }
    },
    [slowDelayMs]
  );

  const onOpenChange = useCallback((key: ModalKey, nextOpen: boolean) => {
    setOpenKey((current) => {
      const next = nextOpen ? key : current === key ? null : current;
      openKeyRef.current = next;
      return next;
    });
  }, []);

  const isBusy = useCallback(() => loadingKeyRef.current !== null || openKeyRef.current !== null, []);

  return { preload: intent.bind, loaded, openKey, slowTrigger, open, onOpenChange, isBusy };
}
