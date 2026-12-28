import {
  Component,
  createContext,
  lazy,
  Suspense,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type ComponentType,
  type ErrorInfo,
  type LazyExoticComponent,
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
import { TopbarProvider } from './context/TopbarContext';
import { AppShell } from './components/AppShell';
import { LoginPage } from './pages/LoginPage';

type ComponentLoader = () => Promise<{ default: ComponentType }>;

const loadInboxDrawer: ComponentLoader = () =>
  import('./components/InboxDrawer').then((m) => ({ default: m.InboxDrawer }));
const loadOverviewPage: ComponentLoader = () =>
  import('./pages/OverviewPage').then((m) => ({ default: m.OverviewPage }));
const loadAliasesPage: ComponentLoader = () =>
  import('./pages/AliasesPage').then((m) => ({ default: m.AliasesPage }));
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

const RouteRetryContext = createContext(0);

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
  // Suspense retries the render after rejection. Keep the rejected component
  // until the boundary advances the nonce so the error reaches its fallback.
  const component = lazy(loader);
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

function RouteTransition({ pathname, children }: { pathname: string; children: ReactNode }) {
  const reduceMotion = usePrefersReducedMotion();
  const lastPath = useRef(pathname);
  const from = lastPath.current;
  // Only remember a route once its lazy content has committed inside Suspense.
  useLayoutEffect(() => {
    lastPath.current = pathname;
  }, [pathname]);

  const enteringDetail = matchPath('/accounts', from) && matchPath('/accounts/:id', pathname);
  const leavingDetail = matchPath('/accounts/:id', from) && matchPath('/accounts', pathname);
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

function AuthenticatedRoutes() {
  const location = useLocation();
  return (
    <RouteErrorBoundary resetKey={location.pathname}>
      <Suspense fallback={<RouteLoadingFallback />}>
        <RouteTransition pathname={location.pathname}>
          <Routes>
            <Route path="/" element={<LazyRoute loader={loadOverviewPage} />} />
            <Route path="/aliases" element={<LazyRoute loader={loadAliasesPage} />} />
            <Route path="/vault" element={<LazyRoute loader={loadVaultPage} />} />
            <Route path="/accounts" element={<LazyRoute loader={loadAccountsPage} />} />
            <Route path="/accounts/:id" element={<LazyRoute loader={loadAccountDetailPage} />} />
            <Route path="/logs" element={<LazyRoute loader={loadLogsPage} />} />
            <Route path="/audit" element={<LazyRoute loader={loadAuditPage} />} />
            <Route path="/settings" element={<LazyRoute loader={loadSettingsPage} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </RouteTransition>
      </Suspense>
    </RouteErrorBoundary>
  );
}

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

  if (booting) {
    return (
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
  }

  if (!authenticated) {
    return <LoginPage />;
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
