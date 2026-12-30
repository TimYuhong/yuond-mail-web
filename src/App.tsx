import {
  Component,
  createContext,
  lazy,
  memo,
  Suspense,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { HashRouter, matchPath, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { motion } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { AlertTriangle, Loader2, RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import './components/inbox-drawer-r51.css';
import { InboxFocusContext } from './components/ui/use-overlay-focus';
import { InboxDrawerScope, useAuthCore } from './context/AuthContext';
import { sharedImport } from './lib/lazyStyles';
import { isAssetFailure, recoverInitialRoute } from './lib/routeRecovery';
import { TopbarProvider } from './context/TopbarContext';
import { AppShell } from './components/AppShell';
import {
  getLoadedComponent,
  loadInboxDrawer,
  ROUTE_LOADERS,
  type ComponentLoader,
} from './lib/routePreload';

// Signed-in sessions do not need the login artwork, stylesheet or theme switcher.
const loadLogin = sharedImport(() => import('./pages/LoginPage').then(m => ({ default: m.LoginPage })));

const RouteRetryContext = createContext(0);

const lazyComponentCache = new WeakMap<
  ComponentLoader,
  { nonce: number; component: ComponentType }
>();

function getLazyComponent(
  loader: ComponentLoader,
  retryNonce: number
): ComponentType {
  const cached = lazyComponentCache.get(loader);
  if (cached && cached.nonce === retryNonce) {
    return cached.component;
  }
  // Suspense retries the render after rejection. Keep the rejected component
  // until the boundary advances the nonce so the error reaches its fallback.
  const component = getLoadedComponent(loader) ?? lazy(loader);
  lazyComponentCache.set(loader, { nonce: retryNonce, component });
  return component;
}

function LazyRoute({ loader }: { loader: ComponentLoader }) {
  const retryNonce = useContext(RouteRetryContext);
  const LazyComponent = useMemo(() => getLazyComponent(loader, retryNonce), [loader, retryNonce]);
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

interface RouteErrorBoundaryProps {
  resetKey: string;
  renderError?: (retry: () => void, reload: () => void) => ReactNode;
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
    if (isAssetFailure(this.state.error)) {
      this.handleReload();
      return;
    }
    this.setState((prev) => ({ error: null, retryNonce: prev.retryNonce + 1 }));
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.error) {
      if (this.props.renderError) {
        return this.props.renderError(this.handleRetry, this.handleReload);
      }
      const failedAsset = isAssetFailure(this.state.error);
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
                {failedAsset ? '页面资源加载失败' : '页面显示异常'}
              </h2>
              <p
                className="text-xs leading-relaxed"
                style={{ color: 'var(--ds-text-muted)' }}
              >
                {failedAsset ? '请检查网络连接后重新加载页面。' : '请重试，若问题仍然存在，请刷新页面。'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={this.handleRetry}>
              <RotateCcw className="size-3.5" strokeWidth={1.7} />
              {failedAsset ? '重试加载页面' : '重试'}
            </Button>
            {!failedAsset && (
              <Button type="button" variant="outline" size="sm" onClick={this.handleReload}>
                <RefreshCw className="size-3.5" strokeWidth={1.7} />
                刷新页面
              </Button>
            )}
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

function RouteTransition({ pathname, children }: { pathname: string; children: ReactNode }) {
  const reduceMotion = usePrefersReducedMotion();
  const lastPath = useRef(pathname);
  const from = lastPath.current;
  // Only remember a route once its lazy content has committed inside Suspense.
  useLayoutEffect(() => {
    lastPath.current = pathname;
  }, [pathname]);

  // The route owns the sole entry animation. Nested page fades used to
  // restart from transparent after the new chunk and toolbar were ready.
  const enteringDetail = (from === '/accounts' || from === '/forwarding') && matchPath('/accounts/:id', pathname);
  const leavingDetail = matchPath('/accounts/:id', from) && (pathname === '/accounts' || pathname === '/forwarding');
  const x = enteringDetail ? 8 : leavingDetail ? -8 : 0;

  return (
    <motion.div
      key={pathname}
      className="flex min-w-0 flex-auto flex-col"
      initial={reduceMotion || from === pathname ? false : { opacity: 0.92, x }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: reduceMotion ? 0 : x ? 0.16 : 0.13, ease: 'easeOut' }}
    >
      {children}
    </motion.div>
  );
}

// There is no prior screen to retain on the first visit. Render the usual
// fallback ourselves until this route's chunk resolves, avoiding a second
// Suspense reveal delay after the application shell has already committed.
function InitialRoute({ loader, fallback }: { loader: ComponentLoader; fallback?: ReactNode }) {
  const [result, setResult] = useState<{ page?: ComponentType; error?: unknown }>(
    () => ({ page: getLoadedComponent(loader) })
  );
  useLayoutEffect(() => {
    if (result.page) return;
    let current = true;
    let timer: number | undefined;
    const url = window.location.href;
    loader().then(
      ({ default: page }) => { if (current) setResult({ page }); },
      error => {
        if (!current) return;
        if (!isAssetFailure(error)) {
          setResult({ error });
          return;
        }
        // Keep the loading surface while the static host finishes a release.
        // Navigating away cancels this recovery, including StrictMode replays.
        timer = window.setTimeout(() => {
          if (current && url === window.location.href && recoverInitialRoute()) return;
          if (current) setResult({ error });
        }, 450);
      }
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [loader, result.page]);
  if ('error' in result) throw result.error;
  const Page = result.page;
  return Page ? <Page /> : (fallback ?? <RouteLoadingFallback />);
}

const AuthenticatedRoutes = memo(function AuthenticatedRoutes() {
  const location = useLocation();
  const initialPath = useRef<string | null>(location.pathname);
  const PageRoute = location.pathname === initialPath.current ? InitialRoute : LazyRoute;
  useLayoutEffect(() => {
    // Returning to the starting route later is an ordinary navigation.
    if (initialPath.current !== location.pathname) initialPath.current = null;
  }, [location.pathname]);
  return (
    <RouteErrorBoundary resetKey={location.pathname}>
      <Suspense fallback={<RouteLoadingFallback />}>
        <RouteTransition pathname={location.pathname}>
          <Routes>
            <Route path="/" element={<PageRoute loader={ROUTE_LOADERS.overview} />} />
            <Route path="/inbox" element={<PageRoute loader={ROUTE_LOADERS.inbox} />} />
            <Route path="/forwarding" element={<PageRoute loader={ROUTE_LOADERS.forwarding} />} />
            <Route path="/aliases" element={<PageRoute loader={ROUTE_LOADERS.aliases} />} />
            <Route path="/vault" element={<PageRoute loader={ROUTE_LOADERS.vault} />} />
            <Route path="/accounts" element={<PageRoute loader={ROUTE_LOADERS.accounts} />} />
            <Route path="/accounts/:id" element={<PageRoute loader={ROUTE_LOADERS.accountDetail} />} />
            <Route path="/logs" element={<PageRoute loader={ROUTE_LOADERS.logs} />} />
            <Route path="/tasks" element={<PageRoute loader={ROUTE_LOADERS.tasks} />} />
            <Route path="/audit" element={<PageRoute loader={ROUTE_LOADERS.audit} />} />
            <Route path="/settings" element={<PageRoute loader={ROUTE_LOADERS.settings} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </RouteTransition>
      </Suspense>
    </RouteErrorBoundary>
  );
});

function InboxFallback({ retry, reload }: { retry?: () => void; reload?: () => void }) {
  const { inboxTarget, closeInbox } = useAuthCore();
  return (
    <Sheet open={Boolean(inboxTarget)} onOpenChange={(open) => !open && closeInbox()}>
      <SheetContent data-inbox-fallback="" className="inbox-drawer-r51" data-loading={retry ? undefined : true}>
        <SheetHeader>
          <SheetTitle>{retry ? '收件箱资源加载失败' : '正在加载收件箱…'}</SheetTitle>
          <SheetDescription>
            {retry ? '请重试加载或刷新页面。' : '加载完成后将自动打开。'}
          </SheetDescription>
        </SheetHeader>
        {retry ? (
          <div className="flex flex-wrap gap-2 px-4">
            <Button type="button" size="sm" onClick={retry}>重试加载</Button>
            <Button type="button" size="sm" variant="outline" onClick={reload}>刷新页面</Button>
          </div>
        ) : (
          <Loader2 className="mx-4 size-4 animate-spin" strokeWidth={1.7} />
        )}
      </SheetContent>
    </Sheet>
  );
}

function LazyInboxDrawer() {
  const { inboxTarget } = useAuthCore();
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!inboxTarget) trigger.current = null;
  }, [inboxTarget]);
  return (
    <InboxFocusContext.Provider value={trigger}>
      <RouteErrorBoundary
        resetKey={inboxTarget ? 'open' : 'closed'}
        renderError={(retry, reload) => <InboxFallback retry={retry} reload={reload} />}
      >
        <Suspense fallback={<InboxFallback />}>
          <InboxDrawerScope>
            <LazyRoute loader={loadInboxDrawer} />
          </InboxDrawerScope>
        </Suspense>
      </RouteErrorBoundary>
    </InboxFocusContext.Provider>
  );
}

export default function App() {
  const { booting, authenticated } = useAuthCore();
  const initialLogin = useRef(true);
  useLayoutEffect(() => {
    if (authenticated) initialLogin.current = false;
  }, [authenticated]);

  if (booting || !authenticated) {
    const waiting = (
      <div
        className="flex min-h-dvh items-center justify-center"
        style={{ backgroundColor: 'var(--op-canvas)' }}
      >
        <Loader2
          className="size-5 animate-spin"
          strokeWidth={1.75}
          style={{ color: 'var(--op-text-3)' }}
        />
      </div>
    );
    if (booting) return waiting;
    return (
      <RouteErrorBoundary resetKey="login">
        <Suspense fallback={waiting}>
          {initialLogin.current
            ? <InitialRoute loader={loadLogin} fallback={waiting} />
            : <LazyRoute loader={loadLogin} />}
        </Suspense>
      </RouteErrorBoundary>
    );
  }

  return (
    <HashRouter>
      <TopbarProvider>
        <AppShell>
          <AuthenticatedRoutes />
        </AppShell>
      </TopbarProvider>
      <LazyInboxDrawer />
    </HashRouter>
  );
}
