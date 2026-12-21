import {
  Component,
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ErrorInfo,
  type LazyExoticComponent,
  type ReactNode,
} from 'react';
import { HashRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AlertTriangle, Loader2, RefreshCw, RotateCcw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuth } from './context/AuthContext';
import { AppShell } from './components/AppShell';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { AliasesPage } from './pages/AliasesPage';

type ComponentLoader = () => Promise<{ default: ComponentType }>;

type IdleWindow = Window & {
  requestIdleCallback?: (
    callback: () => void,
    options?: { timeout?: number }
  ) => number;
  cancelIdleCallback?: (handle: number) => void;
};

const loadVaultPage: ComponentLoader = () =>
  import('./pages/VaultPage').then((m) => ({ default: m.VaultPage }));
const loadAccountsPage: ComponentLoader = () =>
  import('./pages/AccountsPage').then((m) => ({ default: m.AccountsPage }));
const loadAccountDetailPage: ComponentLoader = () =>
  import('./pages/AccountDetailPage').then((m) => ({ default: m.AccountDetailPage }));
const loadLogsPage: ComponentLoader = () =>
  import('./pages/LogsPage').then((m) => ({ default: m.LogsPage }));
const loadAuditPage: ComponentLoader = () =>
  import('./pages/AuditPage').then((m) => ({ default: m.AuditPage }));
const loadSettingsPage: ComponentLoader = () =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }));
const loadInboxDrawer: ComponentLoader = () =>
  import('./components/InboxDrawer').then((m) => ({ default: m.InboxDrawer }));

const RouteRetryContext = createContext(0);
const DrawerRetryContext = createContext(0);

const lazyComponentCache = new WeakMap<
  ComponentLoader,
  { nonce: number; component: LazyExoticComponent<ComponentType> }
>();

function getLazyComponent(
  loader: ComponentLoader,
  retryNonce: number
): LazyExoticComponent<ComponentType> {
  const cached = lazyComponentCache.get(loader);
  if (cached && cached.nonce === retryNonce) {
    return cached.component;
  }
  const component = lazy(() =>
    loader().catch((err: unknown) => {
      const latest = lazyComponentCache.get(loader);
      if (latest && latest.component === component) {
        lazyComponentCache.delete(loader);
      }
      throw err;
    })
  );
  lazyComponentCache.set(loader, { nonce: retryNonce, component });
  return component;
}

function LazyRoute({ loader }: { loader: ComponentLoader }) {
  const retryNonce = useContext(RouteRetryContext);
  const LazyComponent = useMemo(() => getLazyComponent(loader, retryNonce), [loader, retryNonce]);
  return <LazyComponent />;
}

function LazyInboxDrawer() {
  const retryNonce = useContext(DrawerRetryContext);
  const LazyComponent = useMemo(
    () => getLazyComponent(loadInboxDrawer, retryNonce),
    [retryNonce]
  );
  return <LazyComponent />;
}

function RouteLoadingFallback() {
  return (
    <Card className="space-y-4 p-4 sm:p-5">
      <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--ds-text-muted)' }}>
        <Loader2 className="size-4 animate-spin" strokeWidth={1.7} />
        <span>正在加载页面…</span>
      </div>
      <div className="space-y-2.5">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    </Card>
  );
}

function InboxDrawerLoadingFallback({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        className="w-full max-w-xl p-5 sm:max-w-2xl"
        style={{
          backgroundColor: 'var(--ds-surface-card)',
          borderColor: 'var(--ds-border-default)',
        }}
      >
        <SheetTitle className="sr-only">正在加载收件箱</SheetTitle>
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div
              className="flex items-center gap-2 text-xs"
              style={{ color: 'var(--ds-text-muted)' }}
            >
              <Loader2 className="size-4 animate-spin" strokeWidth={1.7} />
              <span>正在加载收件箱…</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={onClose}
              aria-label="关闭收件箱"
            >
              <X className="size-4" strokeWidth={1.7} />
            </Button>
          </div>
          <div className="space-y-2.5">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

interface RouteErrorBoundaryProps {
  resetKey: string;
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  error: Error | null;
  retryNonce: number;
}

class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  state: RouteErrorBoundaryState = {
    error: null,
    retryNonce: 0,
  };

  static getDerivedStateFromError(error: Error): Partial<RouteErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is displayed in the route fallback UI without exposing sensitive details.
  }

  componentDidUpdate(prevProps: RouteErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState((prev) => ({ error: null, retryNonce: prev.retryNonce + 1 }));
    }
  }

  handleRetry = () => {
    this.setState((prev) => ({ error: null, retryNonce: prev.retryNonce + 1 }));
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.error) {
      return (
        <Card className="mx-auto max-w-lg space-y-4 p-5 sm:p-6">
          <div className="flex items-start gap-3">
            <span
              className="grid size-9 shrink-0 place-items-center rounded-[var(--ds-radius-control)]"
              style={{
                backgroundColor: 'var(--ds-status-danger-soft)',
                color: 'var(--ds-status-danger-text)',
              }}
            >
              <AlertTriangle className="size-4" strokeWidth={1.7} />
            </span>
            <div className="min-w-0 space-y-1">
              <h2
                className="text-sm font-semibold"
                style={{ color: 'var(--ds-text-primary)' }}
              >
                页面资源加载失败
              </h2>
              <p
                className="text-xs leading-relaxed"
                style={{ color: 'var(--ds-text-muted)' }}
              >
                可能是网络波动或站点刚完成更新，请重试加载或刷新页面。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={this.handleRetry}>
              <RotateCcw className="size-3.5" strokeWidth={1.7} />
              重试加载
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={this.handleReload}>
              <RefreshCw className="size-3.5" strokeWidth={1.7} />
              刷新页面
            </Button>
          </div>
        </Card>
      );
    }

    return (
      <RouteRetryContext.Provider value={this.state.retryNonce}>
        {this.props.children}
      </RouteRetryContext.Provider>
    );
  }
}

interface InboxDrawerErrorBoundaryProps {
  open: boolean;
  resetKey: string;
  onClose: () => void;
  children: ReactNode;
}

interface InboxDrawerErrorBoundaryState {
  error: Error | null;
  retryNonce: number;
}

class InboxDrawerErrorBoundary extends Component<
  InboxDrawerErrorBoundaryProps,
  InboxDrawerErrorBoundaryState
> {
  state: InboxDrawerErrorBoundaryState = {
    error: null,
    retryNonce: 0,
  };

  static getDerivedStateFromError(error: Error): Partial<InboxDrawerErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is handled locally by the drawer fallback UI.
  }

  componentDidUpdate(prevProps: InboxDrawerErrorBoundaryProps) {
    if (
      this.state.error &&
      this.props.open &&
      (!prevProps.open || prevProps.resetKey !== this.props.resetKey)
    ) {
      this.setState((prev) => ({ error: null, retryNonce: prev.retryNonce + 1 }));
    }
  }

  handleRetry = () => {
    this.setState((prev) => ({ error: null, retryNonce: prev.retryNonce + 1 }));
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.error) {
      if (!this.props.open) return null;
      return (
        <Sheet
          open={this.props.open}
          onOpenChange={(next) => {
            if (!next) this.props.onClose();
          }}
        >
          <SheetContent
            side="right"
            showCloseButton={false}
            className="w-full max-w-xl p-5 sm:max-w-2xl"
            style={{
              backgroundColor: 'var(--ds-surface-card)',
              borderColor: 'var(--ds-border-default)',
            }}
          >
            <SheetTitle className="sr-only">收件箱模块加载失败</SheetTitle>
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <span
                    className="grid size-9 shrink-0 place-items-center rounded-[var(--ds-radius-control)]"
                    style={{
                      backgroundColor: 'var(--ds-status-danger-soft)',
                      color: 'var(--ds-status-danger-text)',
                    }}
                  >
                    <AlertTriangle className="size-4" strokeWidth={1.7} />
                  </span>
                  <div className="min-w-0 space-y-1">
                    <h2
                      className="text-sm font-semibold"
                      style={{ color: 'var(--ds-text-primary)' }}
                    >
                      收件箱模块加载失败
                    </h2>
                    <p
                      className="text-xs leading-relaxed"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      可能是网络波动或站点刚完成更新，请重试加载或刷新页面。
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={this.props.onClose}
                  aria-label="关闭收件箱"
                >
                  <X className="size-4" strokeWidth={1.7} />
                </Button>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" onClick={this.handleRetry}>
                  <RotateCcw className="size-3.5" strokeWidth={1.7} />
                  重试加载
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={this.handleReload}>
                  <RefreshCw className="size-3.5" strokeWidth={1.7} />
                  刷新页面
                </Button>
              </div>
            </div>
          </SheetContent>
        </Sheet>
      );
    }

    return (
      <DrawerRetryContext.Provider value={this.state.retryNonce}>
        {this.props.children}
      </DrawerRetryContext.Provider>
    );
  }
}

function DeferredInboxDrawer() {
  const { inboxTarget, closeInbox } = useAuth();
  const [activated, setActivated] = useState(false);

  useEffect(() => {
    if (inboxTarget && !activated) {
      setActivated(true);
    }
  }, [inboxTarget, activated]);

  useEffect(() => {
    if (activated || typeof window === 'undefined') return;
    const idleWin = window as IdleWindow;
    const prewarm = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadInboxDrawer().catch(() => {
        // Ignore prewarm failures; opening the drawer will retry cleanly.
      });
    };

    if (typeof idleWin.requestIdleCallback === 'function') {
      const id = idleWin.requestIdleCallback(prewarm, { timeout: 3000 });
      return () => {
        idleWin.cancelIdleCallback?.(id);
      };
    }
    const timer = window.setTimeout(prewarm, 1500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activated]);

  const shouldMount = activated || Boolean(inboxTarget);
  if (!shouldMount) return null;

  return (
    <InboxDrawerErrorBoundary
      open={Boolean(inboxTarget)}
      resetKey={inboxTarget?.address ?? ''}
      onClose={closeInbox}
    >
      <Suspense
        fallback={
          <InboxDrawerLoadingFallback open={Boolean(inboxTarget)} onClose={closeInbox} />
        }
      >
        <LazyInboxDrawer />
      </Suspense>
    </InboxDrawerErrorBoundary>
  );
}

function AuthenticatedRoutes() {
  const location = useLocation();
  return (
    <RouteErrorBoundary resetKey={location.pathname}>
      <Suspense fallback={<RouteLoadingFallback />}>
        <Routes>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/aliases" element={<AliasesPage />} />
          <Route path="/vault" element={<LazyRoute loader={loadVaultPage} />} />
          <Route path="/accounts" element={<LazyRoute loader={loadAccountsPage} />} />
          <Route path="/accounts/:id" element={<LazyRoute loader={loadAccountDetailPage} />} />
          <Route path="/logs" element={<LazyRoute loader={loadLogsPage} />} />
          <Route path="/audit" element={<LazyRoute loader={loadAuditPage} />} />
          <Route path="/settings" element={<LazyRoute loader={loadSettingsPage} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </RouteErrorBoundary>
  );
}

export default function App() {
  const { booting, authenticated } = useAuth();

  if (booting) {
    return (
      <div
        className="flex min-h-dvh items-center justify-center"
        style={{ backgroundColor: 'var(--ds-surface-page)' }}
      >
        <Loader2
          className="size-6 animate-spin"
          strokeWidth={1.7}
          style={{ color: 'var(--ds-text-muted)' }}
        />
      </div>
    );
  }

  if (!authenticated) {
    return <LoginPage />;
  }

  return (
    <HashRouter>
      <AppShell>
        <AuthenticatedRoutes />
      </AppShell>
      <DeferredInboxDrawer />
    </HashRouter>
  );
}
