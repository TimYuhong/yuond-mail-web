import { formatUnreadCount } from '@/lib/format';
import { useUnreadSummary } from '../hooks/useUnreadSummary';
import { useAttentionCount } from '../lib/tasks';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTheme } from 'next-themes';
import { motion } from 'motion/react';
import { useHoverPill, type PillBox } from './HoverPill';
import {
  FileText,
  Inbox,
  Send,
  Layers,
  LayoutDashboard,
  LogOut,
  Mail,
  Menu,
  Monitor,
  Moon,
  PanelLeft,
  Search,
  Settings,
  ListChecks,
  ShieldCheck,
  Star,
  Sun,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { rememberOverlayTrigger } from './ui/use-overlay-focus';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import CommandCombobox from '@/design-system/patterns/CommandCombobox.jsx';
import { MailNotificationPopover, NoticeHistoryProvider } from './MailNotificationPopover';
import { AppearancePicker, useAccent } from './AppearancePicker';
import { YuondMark } from './YuondMark';
import { ArrivalIsland } from './ArrivalIsland';
import { StatusDot } from './MailBadges';
import { useAuthCore, useMailAlerts, useVaultUnread } from '../context/AuthContext';
import { useTopbarShell } from '../context/TopbarContext';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { hasChunk, loadChunk, useIdleRoute, useIntentPreloader, type RouteChunkKey } from '@/lib/routePreload';
import { api } from '@/lib/api';
import { mountBrowserSampling } from '@/lib/browserPerformance';
import './app-shell-r51.css';

const INBOX_TRIGGER_SELECTOR =
  '.mail-read-action, .latest-mail-open, .op-arrival-open, .op-code-open, .op-notice-open, .op-notice-bell[data-has-mail]';

function matchInboxTrigger(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  const match = target.closest(INBOX_TRIGGER_SELECTOR);
  if (!match || match.matches(':disabled, [aria-disabled="true"]')) return null;
  return match;
}

const SIDEBAR_STORAGE_KEY = 'yuond_mail_sidebar_collapsed';
const NAV_ACTIVE_SPRING = { type: 'spring' as const, stiffness: 460, damping: 34, mass: 0.45 };
const THEME_THUMB_SPRING = { type: 'spring' as const, stiffness: 480, damping: 34, mass: 0.45 };

const THEME_OPTIONS = [
  { id: 'system', label: '跟随系统', icon: Monitor },
  { id: 'light', label: '浅色模式', icon: Sun },
  { id: 'dark', label: '深色模式', icon: Moon },
] as const;

function handleThemeKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const count = THEME_OPTIONS.length;
  let nextIndex: number;
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      nextIndex = (index + 1) % count;
      break;
    case 'ArrowLeft':
    case 'ArrowUp':
      nextIndex = (index + count - 1) % count;
      break;
    case 'Home':
      nextIndex = 0;
      break;
    case 'End':
      nextIndex = count - 1;
      break;
    default:
      return;
  }

  event.preventDefault();
  // The desktop sidebar can remain mounted behind the mobile drawer.
  const group = event.currentTarget.closest('[role="radiogroup"]');
  const next = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIndex];
  if (!next || next === event.currentTarget) return;
  next.focus();
  next.click();
}

interface NavItemDef {
  id: RouteChunkKey;
  label: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  badge?: number;
}

interface NavGroupDef {
  label: string;
  items: NavItemDef[];
}

function getFallbackRouteTitle(pathname: string): string {
  if (pathname === '/inbox') return '收件箱';
  if (pathname === '/forwarding') return '转发设置';
  if (pathname.startsWith('/aliases')) return '外部邮箱';
  if (pathname.startsWith('/vault')) return '自用收藏';
  if (pathname.startsWith('/accounts/')) return '主号详情';
  if (pathname.startsWith('/accounts')) return '主号管理';
  if (pathname.startsWith('/logs')) return '运行日志';
  if (pathname.startsWith('/tasks')) return '任务中心';
  if (pathname.startsWith('/audit')) return '操作审计';
  if (pathname.startsWith('/settings')) return '设置与状态';
  return '总览';
}

type SidebarVariant = 'desktop' | 'collapsed' | 'mobile';

interface SidebarNavProps {
  navGroups: NavGroupDef[];
  activeId: RouteChunkKey;
  variant: SidebarVariant;
  collapsed: boolean;
  reducedMotion: boolean;
  onLinkClick?: React.MouseEventHandler<HTMLAnchorElement>;
}

// Keep the previous buttons' Space shortcut alongside native link activation.
function handleSidebarLinkKeyDown(event: React.KeyboardEvent<HTMLAnchorElement>) {
  if (event.key !== ' ' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.click();
}

const SidebarNav = React.memo(function SidebarNav({
  navGroups,
  activeId,
  variant,
  collapsed,
  reducedMotion,
  onLinkClick,
}: SidebarNavProps) {
  const isMobile = variant === 'mobile';
  const isCollapsed = !isMobile && collapsed;
  const navRef = useRef<HTMLElement | null>(null);
  const { pill, place, hide } = useHoverPill();
  const itemRefs = useRef(new Map<string, HTMLAnchorElement>());
  const geometryRef = useRef(new Map<string, PillBox>());
  const hoveredIdRef = useRef<string | null>(null);
  const navScope = isMobile ? 'op-mobile-nav' : 'op-desktop-nav';
  const navPreload = useIntentPreloader();

  const measureGeometry = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const navRect = nav.getBoundingClientRect();
    const next = new Map<string, PillBox>();
    itemRefs.current.forEach((el, id) => {
      const rect = el.getBoundingClientRect();
      next.set(id, {
        x: rect.left - navRect.left + nav.scrollLeft,
        y: rect.top - navRect.top + nav.scrollTop,
        width: rect.width,
        height: rect.height,
      });
    });
    geometryRef.current = next;

    const hoveredId = hoveredIdRef.current;
    if (!hoveredId) return;
    const geometry = next.get(hoveredId);
    if (geometry) place(geometry, true);
  }, [place]);

  useLayoutEffect(() => {
    geometryRef.current.clear();
    const nav = navRef.current;
    if (!nav) return undefined;

    // Avoid reading the entire navigation twice per resize. During a width
    // transition measurements are only needed when the pill is visible.
    const onGeometryChange = () => {
      if (hoveredIdRef.current) measureGeometry();
      else geometryRef.current.clear();
    };
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onGeometryChange) : null;
    if (observer) observer.observe(nav);
    else window.addEventListener('resize', onGeometryChange);
    // Section headings also fold vertically. Keep the hover pill on its link.
    if (nav.lastElementChild) observer?.observe(nav.lastElementChild);

    let cancelled = false;
    document.fonts?.ready
      .then(() => {
        if (!cancelled) onGeometryChange();
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      window.removeEventListener('resize', onGeometryChange);
      observer?.disconnect();
    };
  }, [variant, navGroups, measureGeometry, isCollapsed]);

  const hideHover = useCallback(() => {
    hoveredIdRef.current = null;
    hide();
  }, [hide]);

  useLayoutEffect(() => {
    if (hoveredIdRef.current === activeId) hideHover();
  }, [activeId, hideHover]);

  useEffect(() => {
    if (!reducedMotion) return;
    const hoveredId = hoveredIdRef.current;
    if (!hoveredId) return;
    const geometry = geometryRef.current.get(hoveredId);
    if (!geometry) return;
    place(geometry, true);
  }, [reducedMotion, place]);

  const showHover = (id: string) => {
    if (isMobile || id === activeId) {
      hideHover();
      return;
    }
    if (hoveredIdRef.current === id) return;

    let geometry = geometryRef.current.get(id);
    if (!geometry) {
      measureGeometry();
      geometry = geometryRef.current.get(id);
    }
    if (!geometry) return;
    hoveredIdRef.current = id;
    place(geometry, reducedMotion);
  };

  return (
    <nav
      ref={navRef}
      aria-label={isMobile ? '移动端导航' : '后台主导航'}
      className="relative flex-1 min-h-0 overflow-x-hidden overflow-y-auto px-2.5 py-1"
      onPointerLeave={() => {
        hideHover();
        navPreload.cancel();
      }}
      onPointerCancel={navPreload.cancel}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          hideHover();
        }
      }}
    >
      {!isMobile && pill}

      <div className={isMobile ? 'space-y-3.5' : 'op-nav-groups'}>
      {navGroups.map((group, groupIndex) => (
        <div key={group.label} className="space-y-0.5">
          <div
            aria-hidden={isCollapsed || undefined}
            className="op-nav-group-head whitespace-nowrap px-2.5 pt-1 pb-1 text-[11px] font-medium"
            style={{ color: 'var(--op-text-3)' }}
          >
            {group.label}
          </div>
          {!isMobile && groupIndex > 0 ? (
            <div
              className="op-nav-group-divider mx-2 h-px"
              style={{ backgroundColor: 'var(--op-border-subtle)' }}
              aria-hidden="true"
            />
          ) : null}

          {group.items.map((item) => {
            const Icon = item.icon;
            const isActive = activeId === item.id;
            const unit = item.id === 'tasks' ? '项任务需处理' : '封未读邮件';
            const navLabel = item.badge ? `${item.label} · ${item.badge} ${unit}` : item.label;

            const counter = item.badge ? (
              <span className="op-nav-counter relative z-10 ml-auto" data-warn={item.id === 'tasks'} title={navLabel}>
                {item.id === 'tasks' ? item.badge : formatUnreadCount(item.badge)}
              </span>
            ) : null;
            const link = (
              <Link
                key={item.id}
                to={item.id === 'overview' ? '/' : `/${item.id}`}
                ref={(el) => {
                  if (el) itemRefs.current.set(item.id, el);
                  else itemRefs.current.delete(item.id);
                }}
                aria-current={isActive ? 'page' : undefined}
                aria-label={navLabel}
                onPointerEnter={(event) => {
                  if (!isMobile && event.pointerType === 'mouse') showHover(item.id);
                  navPreload.onHoverStart(item.id, event);
                }}
                onPointerLeave={navPreload.cancel}
                onPointerCancel={navPreload.cancel}
                onPointerDown={(event) => {
                  navPreload.onPress(item.id, event);
                }}
                onFocus={() => {
                  if (!isMobile) showHover(item.id);
                  navPreload.onFocus(item.id);
                }}
                onClick={onLinkClick}
                onKeyDown={handleSidebarLinkKeyDown}
                className={`group relative flex items-center rounded-[8px] text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--ds-border-focus)] ${
                  isMobile
                    ? 'h-10 w-full gap-2.5 px-3 text-[13.5px] lg:h-9'
                    : 'h-9 w-full gap-2.5 px-3.5 text-[13.5px]'
                } ${
                  isActive
                    ? 'font-semibold text-[var(--op-accent)]'
                    : `font-medium text-[var(--op-text-2)] hover:text-[var(--op-text-1)]${
                        isMobile ? '' : ' focus:text-[var(--op-text-1)]'
                      }`
                }`}
              >
                {/* Smooth spring active pill with subtle left hairline marker */}
                {isActive ? (
                  <motion.span
                    aria-hidden="true"
                    layoutId={`${navScope}-active-pill`}
                    transition={reducedMotion ? { duration: 0 } : NAV_ACTIVE_SPRING}
                    className="pointer-events-none absolute inset-0 rounded-[8px] border"
                    style={{
                      backgroundColor: 'var(--op-nav-active-bg)',
                      borderColor: 'var(--op-nav-active-border)',
                      boxShadow: 'var(--op-nav-active-shadow)',
                    }}
                  >
                    <span
                      className="absolute top-1/2 left-[3px] h-4 w-[3px] -translate-y-1/2 rounded-full"
                      style={{ backgroundColor: 'var(--op-accent)' }}
                    />
                  </motion.span>
                ) : null}

                <Icon
                  className="op-nav-icon relative z-10 size-4 shrink-0 motion-safe:transition-colors"
                  strokeWidth={isActive ? 1.9 : 1.7}
                />
                {isMobile ? (
                  <>
                    <span className="relative z-10 min-w-0 flex-1 truncate">{item.label}</span>
                    {counter}
                  </>
                ) : (
                  <>
                    <span
                      className="op-nav-label relative z-10 flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden"
                      aria-hidden={isCollapsed || undefined}
                    >
                      <span className="shrink-0 whitespace-nowrap">{item.label}</span>
                      {counter}
                    </span>
                    {item.badge ? (
                      <span
                        className="op-nav-dot absolute top-1.5 right-2.5 z-10 size-[7px] rounded-full border"
                        style={{
                          backgroundColor: item.id === 'tasks' ? 'var(--op-status-warn)' : 'var(--op-action)',
                          borderColor: isActive ? 'var(--op-nav-active-bg)' : 'var(--op-sheet)',
                        }}
                        aria-hidden="true"
                      />
                    ) : null}
                  </>
                )}
              </Link>
            );

            if (isMobile) return link;

            return (
              <Tooltip key={item.id}>
                <TooltipTrigger asChild>{link}</TooltipTrigger>
                {isCollapsed ? <TooltipContent side="right">{navLabel}</TooltipContent> : null}
              </Tooltip>
            );
          })}
        </div>
      ))}
      </div>
    </nav>
  );
});

// A delivery changes the island and notification history. Keep the much
// larger workspace tree out of that subscription.
function AlertHistory({ children }: { children: React.ReactNode }) {
  const { notifications } = useMailAlerts();
  return <NoticeHistoryProvider items={notifications}>{children}</NoticeHistoryProvider>;
}

function MobileNavigation({ render }: { render: (variant: SidebarVariant) => React.ReactNode }) {
  return render('mobile');
}

function LiveIsland({ reducedMotion }: { reducedMotion: boolean }) {
  const { arrival } = useMailAlerts();
  return <ArrivalIsland arrival={arrival} reducedMotion={reducedMotion} />;
}

const desktopQuery = '(min-width: 64rem)';

function useDesktopNavigation() {
  const [desktop, setDesktop] = useState(() =>
    typeof window === 'undefined' || !window.matchMedia || window.matchMedia(desktopQuery).matches
  );
  useEffect(() => {
    if (!window.matchMedia) return;
    const media = window.matchMedia(desktopQuery);
    const update = () => setDesktop(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, []);
  return desktop;
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { theme, resolvedTheme, setTheme } = useTheme();
  const accent = useAccent();
  const reducedMotion = usePrefersReducedMotion();
  const { sseConnected, logout, session, sessionGen, inboxSessionKey } = useAuthCore();
  const { setLeftSlot, setActionsSlot, hasPageTopbar, hasActions, flush } = useTopbarShell();

  // Radix menus have their own anchor. Centered portals only need a short cue
  // towards the point of activation; do not move the page or snapshot mail.
  useEffect(() => {
    if (reducedMotion) return;
    let point: { x: number; y: number; at: number } | null = null;
    const remember = (event: MouseEvent) => {
      point = event.detail ? { x: event.clientX, y: event.clientY, at: performance.now() } : null;
    };
    const position = (event: AnimationEvent) => {
      if (!point || !(event.target instanceof HTMLElement)) return;
      if (event.animationName !== 'op-dialog-in' && event.animationName !== 'op-reader-in') return;
      if (performance.now() - point.at < 700) {
        const style = event.target.style;
        style.setProperty('--op-from-x', (point.x / innerWidth - .5) * 40 + 'px');
        style.setProperty('--op-from-y', (point.y / innerHeight - .5) * 32 + 'px');
      }
      point = null;
    };
    document.addEventListener('click', remember, true);
    document.addEventListener('animationstart', position);
    return () => {
      document.removeEventListener('click', remember, true);
      document.removeEventListener('animationstart', position);
    };
  }, [reducedMotion]);

  const mainRef = useRef<HTMLElement | null>(null);
  useEffect(() => mountBrowserSampling(mainRef.current), [sessionGen]);
  const topbarRef = useRef<HTMLElement | null>(null);
  const desktopSearchRef = useRef<HTMLInputElement | null>(null);
  const mobileSearchRef = useRef<HTMLInputElement | null>(null);
  const pendingDesktopSearchFocusRef = useRef(false);
  const pendingMobileSearchFocusRef = useRef(false);
  const themeRequest = useRef(0);
  const themeTransitioningRef = useRef(false);
  const themeAnimRef = useRef<Animation | null>(null);

  const [mobileOpen, setMobileOpen] = useState(false);
  const desktop = useDesktopNavigation();
  useEffect(() => {
    if (desktop) setMobileOpen(false);
  }, [desktop]);
  const brandPreload = useIntentPreloader();
  const inboxPreload = useIntentPreloader();
  const hoveredInboxTriggerRef = useRef<Element | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const isMac = useMemo(() => {
    if (typeof navigator === 'undefined') return false;
    return /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  }, []);

  const shortcutHint = isMac ? '⌘K' : 'Ctrl K';

  useEffect(() => {
    // Browser chrome can wait for the next frame. Reading computed styles
    // here synchronously used to flush the complete workbench during mount.
    const frame = requestAnimationFrame(() => {
      const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (!meta) return;
      const surface = getComputedStyle(document.documentElement).getPropertyValue('--op-workspace').trim();
      meta.content = surface || (resolvedTheme === 'dark' ? '#0c131b' : '#f7fbfc');
    });
    return () => cancelAnimationFrame(frame);
  }, [resolvedTheme, accent]);

  // The mobile actions can wrap to a second row. Sonner sits outside AppShell.
  useLayoutEffect(() => {
    const topbar = topbarRef.current;
    if (!topbar) return;
    const root = document.documentElement;
    let height = 0;
    const updateHeight = (entries?: ResizeObserverEntry[]) => {
      const next = Math.round(entries?.[0]?.borderBoxSize?.[0]?.blockSize ?? topbar.offsetHeight);
      if (next === height) return;
      height = next;
      root.style.setProperty('--op-topbar-height', `${height}px`);
    };
    // ResizeObserver runs before paint. Do not force layout while portals and
    // the route's Suspense fallback are still being attached.
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateHeight) : null;
    if (observer) observer.observe(topbar, { box: 'border-box' });
    else updateHeight();
    return () => {
      observer?.disconnect();
      root.style.removeProperty('--op-topbar-height');
    };
  }, []);

  const handleCollapsedChange = useCallback((next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // ignore storage quota / privacy mode errors
    }
  }, []);

  const vaultAccountParam =
    location.pathname === '/vault' ? new URLSearchParams(location.search).get('account') || '' : '';

  const scrollKey = location.pathname + '?' + vaultAccountParam;
  const priorScrollKey = useRef(scrollKey);
  // Writing either scroll position forces layout of the incoming page. Only
  // reset the surfaces that moved, before the first frame of the new route.
  const scrolled = useRef({ page: false, main: false });
  useLayoutEffect(() => {
    const remember = () => { scrolled.current.page = true; };
    window.addEventListener('scroll', remember, { passive: true });
    return () => window.removeEventListener('scroll', remember);
  }, []);
  useLayoutEffect(() => {
    if (priorScrollKey.current === scrollKey) return;
    priorScrollKey.current = scrollKey;
    if (scrolled.current.main && mainRef.current) mainRef.current.scrollTop = 0;
    if (scrolled.current.page) window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    scrolled.current.main = scrolled.current.page = false;
  }, [scrollKey]);

  useEffect(() => {
    hoveredInboxTriggerRef.current = null;
    inboxPreload.cancel();
  }, [location.pathname, inboxPreload]);

  // Focus desktop search after expanding from collapsed state
  useEffect(() => {
    if (!collapsed && pendingDesktopSearchFocusRef.current) {
      pendingDesktopSearchFocusRef.current = false;
      const frame = window.requestAnimationFrame(() => {
        desktopSearchRef.current?.focus();
        desktopSearchRef.current?.select();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [collapsed]);

  // Focus mobile search if drawer was opened via keyboard shortcut
  useEffect(() => {
    if (mobileOpen && pendingMobileSearchFocusRef.current) {
      pendingMobileSearchFocusRef.current = false;
      const timer = window.setTimeout(() => {
        mobileSearchRef.current?.focus();
        mobileSearchRef.current?.select();
      }, 60);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [mobileOpen]);

  // Handle Ctrl/Cmd+K when desktop sidebar is collapsed or on mobile viewport
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      const isDesktop = window.matchMedia(desktopQuery).matches;
      if (isDesktop) {
        if (!collapsed) return; // Handled directly by mounted desktop CommandCombobox
        event.preventDefault();
        pendingDesktopSearchFocusRef.current = true;
        handleCollapsedChange(false);
      } else {
        event.preventDefault();
        if (mobileOpen) {
          mobileSearchRef.current?.focus();
          mobileSearchRef.current?.select();
        } else {
          pendingMobileSearchFocusRef.current = true;
          setMobileOpen(true);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [collapsed, handleCollapsedChange, mobileOpen]);

  const attentionCount = useAttentionCount();
  const vaultUnread = useVaultUnread()?.mails ?? 0;
  const { mails: externalUnread } = useUnreadSummary();

  const activeId = useMemo<RouteChunkKey>(() => {
    const p = location.pathname;
    if (p === '/inbox') return 'inbox';
    if (p === '/forwarding') return 'forwarding';
    if (p.startsWith('/aliases')) return 'aliases';
    if (p.startsWith('/vault')) return 'vault';
    if (p.startsWith('/accounts')) return 'accounts';
    if (p.startsWith('/logs')) return 'logs';
    if (p.startsWith('/tasks')) return 'tasks';
    if (p.startsWith('/audit')) return 'audit';
    if (p.startsWith('/settings')) return 'settings';
    return 'overview';
  }, [location.pathname]);

  useIdleRoute(activeId, externalUnread + vaultUnread > 0);

  const fallbackTitle = useMemo(
    () => getFallbackRouteTitle(location.pathname),
    [location.pathname]
  );

  const navGroups = useMemo<NavGroupDef[]>(
    () => [
      {
        label: '工作台',
        items: [
          { id: 'overview', label: '总览', icon: LayoutDashboard },
          { id: 'inbox', label: '收件箱', icon: Inbox, badge: externalUnread + vaultUnread },
          { id: 'tasks', label: '任务中心', icon: ListChecks, badge: attentionCount },
          { id: 'aliases', label: '外部邮箱', icon: Mail, badge: externalUnread },
          { id: 'vault', label: '自用收藏', icon: Star, badge: vaultUnread },
        ],
      },
      {
        label: '邮箱管理',
        items: [
          { id: 'accounts', label: '主号管理', icon: Layers },
          { id: 'forwarding', label: '转发设置', icon: Send },
        ],
      },
      {
        label: '系统',
        items: [
          { id: 'logs', label: '运行日志', icon: FileText },
          { id: 'audit', label: '操作审计', icon: ShieldCheck },
          { id: 'settings', label: '设置与状态', icon: Settings },
        ],
      },
    ],
    [externalUnread, vaultUnread, attentionCount]
  );

  const commandGroups = useMemo(
    () => [
      {
        heading: '页面导航',
        items: [
          { id: 'nav:/overview', label: '总览', meta: 'KPI 与实时状态' },
          { id: 'nav:/inbox', label: '收件箱', meta: '历史邮件、主号与阅读状态', keywords: '未读 已读 收信 来信' },
          { id: 'nav:/forwarding', label: '转发设置', meta: 'iCloud 与 Maddy 转发' },
          { id: 'nav:/aliases', label: '外部邮箱', meta: '不含自用收藏', keywords: '全部邮箱 全部隐私邮箱 隐私邮箱 别名' },
          { id: 'nav:/vault', label: '自用收藏', meta: '按用途与主号隔离' },
          { id: 'nav:/accounts', label: '主号管理', meta: 'iCloud 与域名接入' },
          { id: 'nav:/logs', label: '运行日志', meta: '全部日志与筛选' },
          { id: 'nav:/tasks', label: '任务中心', meta: '本次会话的操作结果' },
          { id: 'nav:/audit', label: '操作审计', meta: '历史变更日志' },
          { id: 'nav:/settings', label: '设置与状态', meta: '安全、IDLE 与监控' },
        ],
      },
    ],
    []
  );

  const handleMobileLinkClick = useCallback((event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    setMobileOpen(false);
  }, []);

  const prepareLink = useCallback((path: string) => {
    const page = path.split('?')[0];
    if (page === '/aliases' || page === '/vault' || page === '/inbox') {
      // Start the route import and the list read together on activation only.
      void loadChunk(page === '/aliases' ? 'aliases' : page === '/vault' ? 'vault' : 'inbox').catch(() => {});
    }
    api.prepareList(path, location.pathname, inboxSessionKey);
  }, [location.pathname, inboxSessionKey]);

  const handleCommandSelect = useCallback(
    (item: { id: string; label: string; meta?: string }) => {
      const target = item.id.replace(/^nav:/, '');
      prepareLink(target);
      navigate(target === '/overview' ? '/' : target);
      setMobileOpen(false);
    },
    [navigate, prepareLink]
  );

  useEffect(() => {
    return () => {
      themeAnimRef.current?.cancel();
      themeAnimRef.current = null;
      const root = document.documentElement;
      if (root.dataset.magicuiThemeVt === 'active') {
        delete root.dataset.magicuiThemeVt;
        root.style.removeProperty('--magicui-theme-toggle-vt-duration');
        root.style.removeProperty('--magicui-theme-vt-clip-from');
      }
    };
  }, []);

  const username = session?.admin?.username || 'admin';
  const avatarInitial = username.slice(0, 1).toUpperCase();
  const currentThemeMode: 'system' | 'light' | 'dark' =
    theme === 'system' || theme === 'dark' || theme === 'light' ? theme : 'light';

  const switchThemeWithTransition = useCallback(
    (nextMode: 'system' | 'light' | 'dark', triggerEl: HTMLElement | null) => {
      const root = document.documentElement;
      const request = ++themeRequest.current;
      const nextIsDark =
        nextMode === 'dark'
          ? true
          : nextMode === 'light'
            ? false
            : window.matchMedia('(prefers-color-scheme: dark)').matches;
      const currentIsDark = root.classList.contains('dark');

      const apply = () => {
        root.classList.toggle('dark', nextIsDark);
        setTheme(nextMode);
      };

      const docWithVt = document as Document & {
        startViewTransition?: (cb: () => void) => {
          ready?: Promise<void>;
          finished?: Promise<void>;
        };
      };

      if (
        reducedMotion ||
        nextIsDark === currentIsDark ||
        !triggerEl ||
        themeTransitioningRef.current ||
        root.dataset.magicuiThemeVt === 'active' ||
        typeof docWithVt.startViewTransition !== 'function'
      ) {
        apply();
        return;
      }

      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const rect = triggerEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const maxRadius = Math.hypot(
        Math.max(cx, viewportWidth - cx),
        Math.max(cy, viewportHeight - cy)
      );
      const xPct = `${(cx / viewportWidth) * 100}%`;
      const yPct = `${(cy / viewportHeight) * 100}%`;
      const rPct = `${(maxRadius / (Math.hypot(viewportWidth, viewportHeight) / Math.SQRT2)) * 100}%`;
      const clipPath = [`circle(0% at ${xPct} ${yPct})`, `circle(${rPct} at ${xPct} ${yPct})`];
      const duration = 400;

      root.dataset.magicuiThemeVt = 'active';
      root.style.setProperty('--magicui-theme-toggle-vt-duration', `${duration}ms`);
      root.style.setProperty('--magicui-theme-vt-clip-from', clipPath[0]);

      const cleanup = () => {
        themeTransitioningRef.current = false;
        delete root.dataset.magicuiThemeVt;
        root.style.removeProperty('--magicui-theme-toggle-vt-duration');
        root.style.removeProperty('--magicui-theme-vt-clip-from');
        themeAnimRef.current?.cancel();
        themeAnimRef.current = null;
      };

      themeTransitioningRef.current = true;
      const transition = docWithVt.startViewTransition(() => {
        if (themeRequest.current === request) flushSync(apply);
      });
      if (typeof transition?.finished?.finally === 'function') {
        transition.finished.finally(cleanup).catch(() => {});
      } else {
        cleanup();
      }
      if (transition?.ready && typeof transition.ready.then === 'function') {
        transition.ready
          .then(() => {
            if (themeRequest.current !== request) return;
            themeAnimRef.current = root.animate(
              { clipPath },
              {
                duration,
                easing: 'ease-in-out',
                fill: 'forwards',
                pseudoElement: '::view-transition-new(root)',
              }
            );
          })
          .catch(() => {});
      }
    },
    [reducedMotion, setTheme]
  );

  const cycleThemeMode = useCallback(
    (triggerEl: HTMLElement | null) => {
      const order: Array<'system' | 'light' | 'dark'> = ['system', 'light', 'dark'];
      const idx = order.indexOf(currentThemeMode);
      switchThemeWithTransition(order[(idx + 1) % order.length], triggerEl);
    },
    [currentThemeMode, switchThemeWithTransition]
  );

  const renderQuietSidebarContent = useCallback((variant: SidebarVariant) => {
    const isCollapsed = variant === 'collapsed';
    const isMobile = variant === 'mobile';
    const onLinkClick = isMobile ? handleMobileLinkClick : undefined;
    const navScope = isMobile ? 'op-mobile-nav' : 'op-desktop-nav';

    return (
      <div className="flex h-full min-h-0 flex-col select-none">
        {/* Brand Row (aligned 52px hairline with right topbar) */}
        <div
          className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b px-3.5 lg:pl-[18px]"
          style={{ borderColor: 'var(--op-border-subtle)' }}
        >
          <Link
            to="/"
            onPointerEnter={(event) => brandPreload.onHoverStart('overview', event)}
            onPointerLeave={brandPreload.cancel}
            onPointerCancel={brandPreload.cancel}
            onPointerDown={(event) => brandPreload.onPress('overview', event)}
            onFocus={() => brandPreload.onFocus('overview')}
            onClick={onLinkClick}
            onKeyDown={handleSidebarLinkKeyDown}
            aria-label="Yuond Mail 返回总览"
            className="flex min-w-0 items-center gap-2.5 rounded-[8px] py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ds-border-focus)] lg:flex-1"
          >
            <YuondMark size={28} className="shrink-0 text-[var(--op-brand-mark)]" />
            {isMobile ? (
              <span translate="no" className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--op-text-1)]">
                Yuond Mail
              </span>
            ) : (
              <span className="op-brand-text min-w-0 flex-1 overflow-hidden">
                <span
                  translate="no"
                  className="inline-block whitespace-nowrap text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--op-text-1)]"
                >
                  Yuond Mail
                </span>
              </span>
            )}
          </Link>

          <span
            className="op-brand-badge shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold tracking-[0.06em] whitespace-nowrap uppercase"
            style={{
              backgroundColor: 'var(--op-recessed)',
              color: 'var(--op-text-3)',
            }}
          >
            CONSOLE
          </span>
        </div>

        {/* Search Trigger / CommandCombobox */}
        <div
          className={
            isCollapsed ? 'flex shrink-0 px-3.5 pt-3 pb-2' : 'shrink-0 px-3 pt-3 pb-2'
          }
        >
          {isCollapsed ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="跳转到页面"
                  onClick={() => {
                    pendingDesktopSearchFocusRef.current = true;
                    handleCollapsedChange(false);
                  }}
                  className="op-sidebar-tool inline-flex size-9 items-center justify-center rounded-[8px] border transition-colors"
                >
                  <Search className="size-4" strokeWidth={1.75} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">跳转到页面 ({shortcutHint})</TooltipContent>
            </Tooltip>
          ) : (
            <CommandCombobox
              groups={commandGroups}
              placeholder="跳转到页面…"
              shortcutHint={isMobile ? '' : shortcutHint}
              enableShortcut={variant === 'desktop'}
              inputRef={isMobile ? mobileSearchRef : desktopSearchRef}
              ariaLabel={isMobile ? '移动端页面快捷导航' : '页面快捷导航'}
              className="op-sidebar-search w-full"
              onSelect={handleCommandSelect}
            />
          )}
        </div>

        {/* Grouped Navigation (with smooth spring hover & active sliding pills, zero panel jelly) */}
        <SidebarNav
          navGroups={navGroups}
          activeId={activeId}
          variant={isMobile ? 'mobile' : 'desktop'}
          collapsed={isCollapsed}
          reducedMotion={reducedMotion}
          onLinkClick={onLinkClick}
        />

        {/* Appearance 3-State Theme Switcher (System / Light / Dark) */}
        <div
          className={`shrink-0 border-t ${
            isCollapsed ? 'flex flex-col items-start gap-1 px-4 py-2' : 'flex items-center justify-between gap-2 px-3.5 py-2.5'
          }`}
          style={{ borderColor: 'var(--op-border-subtle)' }}
        >
          <AppearancePicker collapsed={isCollapsed} />
          {isCollapsed ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={(e) => cycleThemeMode(e.currentTarget)}
                  aria-label={`切换外观（当前：${THEME_OPTIONS.find((o) => o.id === currentThemeMode)?.label}）`}
                  className="op-sidebar-tool inline-flex size-8 items-center justify-center rounded-full border transition-colors"
                >
                  {currentThemeMode === 'system' ? (
                    <Monitor className="size-3.5" strokeWidth={1.75} />
                  ) : currentThemeMode === 'dark' ? (
                    <Moon className="size-3.5" strokeWidth={1.75} />
                  ) : (
                    <Sun className="size-3.5" strokeWidth={1.75} />
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">
                外观：{THEME_OPTIONS.find((o) => o.id === currentThemeMode)?.label}（点击切换）
              </TooltipContent>
            </Tooltip>
          ) : (
            <>
              <div
                role="radiogroup"
                aria-label="外观模式"
                className="op-theme-modes inline-flex items-center rounded-full border p-[3px]"
                style={{
                  backgroundColor: 'var(--op-recessed)',
                  borderColor: 'var(--op-border)',
                }}
              >
                {THEME_OPTIONS.map((opt, index) => {
                  const OptIcon = opt.icon;
                  const active = currentThemeMode === opt.id;
                  return (
                    <Tooltip key={opt.id}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={active}
                          aria-label={opt.label}
                          tabIndex={active ? 0 : -1}
                          onKeyDown={(event) => handleThemeKeyDown(event, index)}
                          onClick={(e) => switchThemeWithTransition(opt.id, e.currentTarget)}
                          className={`relative grid size-9 place-items-center rounded-full lg:size-7 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--ds-border-focus)] ${
                            active
                              ? 'text-[var(--op-text-1)]'
                              : 'text-[var(--op-text-3)] hover:text-[var(--op-text-1)]'
                          }`}
                        >
                          {active ? (
                            <motion.span
                              aria-hidden="true"
                              layoutId={`${navScope}-theme-thumb`}
                              transition={reducedMotion ? { duration: 0 } : THEME_THUMB_SPRING}
                              className="pointer-events-none absolute inset-0 rounded-full border"
                              style={{
                                backgroundColor: 'var(--op-sheet)',
                                borderColor: 'var(--op-border)',
                                boxShadow: '0 1px 3px rgba(15, 17, 21, 0.1)',
                              }}
                            />
                          ) : null}
                          <OptIcon className="relative z-10 size-4 lg:size-3.5" strokeWidth={1.75} />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top">{opt.label}</TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* User & SSE Status Footer */}
        <div
          className={`shrink-0 border-t ${
            isCollapsed
              ? 'flex flex-col items-start gap-2 px-4 py-2.5'
              : 'flex items-center justify-between gap-2 px-3 py-2.5 lg:px-4'
          }`}
          style={{ borderColor: 'var(--op-border-subtle)' }}
        >
          {isCollapsed ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <div
                  className="relative grid size-8 place-items-center rounded-[8px] border text-[12px] font-semibold text-[var(--op-text-1)]"
                  style={{
                    backgroundColor: 'var(--op-recessed)',
                    borderColor: 'var(--op-border)',
                  }}
                >
                  {avatarInitial}
                  <span
                    className={`op-status-dot absolute -right-0.5 -bottom-0.5 ${
                      sseConnected ? 'is-ok' : 'is-warn'
                    }`}
                    aria-hidden="true"
                  />
                </div>
              </TooltipTrigger>
              <TooltipContent side="right">
                {username} · {sseConnected ? 'SSE 实时在线' : 'SSE 重连中'}
              </TooltipContent>
            </Tooltip>
          ) : (
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                className="grid size-7 shrink-0 place-items-center rounded-[8px] border text-[12px] font-semibold text-[var(--op-text-1)]"
                style={{
                  backgroundColor: 'var(--op-recessed)',
                  borderColor: 'var(--op-border)',
                }}
              >
                {avatarInitial}
              </span>
              <div className="min-w-0">
                <p className="truncate text-[12.5px] leading-tight font-semibold text-[var(--op-text-1)]">
                  {username}
                </p>
                <p className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-tight text-[var(--op-text-3)]">
                  <span
                    className={`op-status-dot ${sseConnected ? 'is-ok' : 'is-warn'}`}
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {sseConnected ? 'SSE 实时在线' : 'SSE 重连中'}
                  </span>
                </p>
              </div>
            </div>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => logout()}
                aria-label="退出登录"
                className="size-[var(--console-action-height)] rounded-[var(--console-action-radius)] text-[var(--op-text-3)] hover:bg-[var(--op-nav-hover-bg)] hover:text-[var(--op-text-1)]"
              >
                <LogOut className="size-3.5" strokeWidth={1.75} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">退出登录</TooltipContent>
          </Tooltip>
        </div>
      </div>
    );
  }, [
    activeId, avatarInitial, brandPreload, commandGroups, currentThemeMode, cycleThemeMode,
    handleCollapsedChange, handleCommandSelect, handleMobileLinkClick, logout, navGroups,
    reducedMotion, shortcutHint, sseConnected, switchThemeWithTransition, username,
  ]);

  // Keep the search, theme picker and navigation mounted across filter and
  // topbar updates. Narrow screens only need their own navigation sheet.
  const sidebar = useMemo(() => desktop
    ? renderQuietSidebarContent(collapsed ? 'collapsed' : 'desktop')
    : null, [desktop, collapsed, renderQuietSidebarContent]);

  const handleFramePointerOver = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== 'mouse' || hasChunk('inboxDrawer')) {
        hoveredInboxTriggerRef.current = null;
        return;
      }
      const trigger = matchInboxTrigger(event.target);
      if (!trigger) {
        if (hoveredInboxTriggerRef.current) {
          hoveredInboxTriggerRef.current = null;
          inboxPreload.cancel();
        }
        return;
      }
      if (hoveredInboxTriggerRef.current === trigger) return;
      hoveredInboxTriggerRef.current = trigger;
      inboxPreload.onHoverStart('inboxDrawer', event);
    },
    [inboxPreload]
  );

  const handleFramePointerOut = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== 'mouse' || !hoveredInboxTriggerRef.current) return;
      if (hasChunk('inboxDrawer')) {
        hoveredInboxTriggerRef.current = null;
        return;
      }
      if (
        event.relatedTarget instanceof Node &&
        hoveredInboxTriggerRef.current.contains(event.relatedTarget)
      ) {
        return;
      }
      hoveredInboxTriggerRef.current = null;
      inboxPreload.cancel();
    },
    [inboxPreload]
  );

  const handleFramePointerLeaveOrCancel = useCallback(() => {
    if (!hoveredInboxTriggerRef.current) return;
    hoveredInboxTriggerRef.current = null;
    inboxPreload.cancel();
  }, [inboxPreload]);

  const handleFramePointerDownCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (hasChunk('inboxDrawer') || !matchInboxTrigger(event.target)) return;
      hoveredInboxTriggerRef.current = null;
      inboxPreload.onPress('inboxDrawer', event);
    },
    [inboxPreload]
  );

  const handleFrameFocusCapture = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (hasChunk('inboxDrawer') || !matchInboxTrigger(event.target)) return;
      hoveredInboxTriggerRef.current = null;
      inboxPreload.onFocus('inboxDrawer');
    },
    [inboxPreload]
  );

  const frame = (
    <div
      className="op-app-frame op-app-frame-r51"
      onClickCapture={event => {
        rememberOverlayTrigger(event);
        if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey ||
            event.shiftKey || !(event.target instanceof Element)) return;
        const link = event.target.closest<HTMLAnchorElement>('a[href^="#/"]');
        if (link && !link.target && !link.hasAttribute('download')) prepareLink(link.hash.slice(1));
      }}
      onPointerOver={handleFramePointerOver}
      onPointerOut={handleFramePointerOut}
      onPointerLeave={handleFramePointerLeaveOrCancel}
      onPointerCancel={handleFramePointerLeaveOrCancel}
      onPointerDownCapture={handleFramePointerDownCapture}
      onFocusCapture={handleFrameFocusCapture}
    >
      {/* Desktop Static Floating Sidebar Sheet (symmetric with right .op-sheet, zero jelly motion) */}
      <aside
        data-collapsed={collapsed ? 'true' : 'false'}
        className={`op-sidebar-sheet op-sidebar-sheet-r51 hidden shrink-0 flex-col transition-[width] duration-200 ease-out motion-reduce:transition-none lg:flex ${
          collapsed ? 'w-[64px]' : 'w-[232px]'
        }`}
      >
        {sidebar}
      </aside>

      {/* Mobile Navigation Drawer */}
      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent
          side="left"
          showCloseButton={false}
          onOpenAutoFocus={(event) => {
            if (!pendingMobileSearchFocusRef.current) {
              event.preventDefault();
              (event.currentTarget as HTMLElement).focus({ preventScroll: true });
            }
          }}
          className="op-navigation-sheet w-[264px] max-w-[85vw] p-0"
          style={{
            backgroundColor: 'var(--op-sheet)',
            borderColor: 'var(--op-border)',
          }}
        >
          <SheetTitle className="sr-only">后台导航菜单</SheetTitle>
          <MobileNavigation render={renderQuietSidebarContent} />
        </SheetContent>
      </Sheet>

      {/* Right Level 1 Elevated Main Workspace Sheet */}
      <div className="op-sheet op-sheet-r51 flex-1">
        {/* 52px Unified Topbar */}
        <header
          ref={topbarRef}
          data-r51-shell-topbar="true"
          className="sticky top-0 z-[var(--ds-z-sticky)] flex h-[52px] shrink-0 items-center justify-between gap-2 border-b px-3 sm:px-5 lg:static lg:z-auto"
          style={{
            backgroundColor: 'var(--op-sheet)',
            borderColor: 'var(--op-border-subtle)',
          }}
        >
          {/* Left: Toggle + Divider + PageTopbar Slot (or Fallback Title) */}
          <div className="flex min-w-0 flex-1 items-center gap-1 sm:gap-2.5">
            {/* Desktop Sidebar Collapse Toggle */}
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => handleCollapsedChange(!collapsed)}
                  aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
                  aria-expanded={!collapsed}
                  className="hidden size-7 shrink-0 items-center justify-center rounded-[7px] text-[var(--op-text-2)] transition-colors hover:bg-[var(--op-hover)] hover:text-[var(--op-text-1)] lg:inline-flex"
                >
                  <PanelLeft className="size-4" strokeWidth={1.7} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {collapsed ? '展开侧边栏' : '收起侧边栏'}
              </TooltipContent>
            </Tooltip>

            {/* Mobile Drawer Trigger */}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-8 shrink-0 lg:hidden"
              onClick={() => setMobileOpen(true)}
              aria-label="打开导航"
            >
              <Menu className="size-4" strokeWidth={1.7} />
            </Button>

            <span
              className="hidden h-4 w-px shrink-0 sm:block"
              style={{ backgroundColor: 'var(--op-border)' }}
              aria-hidden="true"
            />

            {/* Declarative <PageTopbar> Portal Target (Left) */}
            <div
              ref={setLeftSlot}
              className={hasPageTopbar ? 'flex min-w-0 flex-1 items-center gap-2' : 'hidden'}
            />

            {/* Graceful Route Title Fallback for Pages Not Rendering <PageTopbar> */}
            {!hasPageTopbar ? (
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                  {fallbackTitle}
                </span>
                {activeId === 'overview' ? (
                  <StatusDot
                    pill
                    tone={sseConnected ? 'ok' : 'warn'}
                    label={sseConnected ? '实时推送在线' : '推送重连中'}
                    className="max-sm:hidden"
                  />
                ) : null}
              </div>
            ) : null}
          </div>

          <LiveIsland reducedMotion={reducedMotion} />

          {/* Right: <PageTopbar> Actions Portal + Divider + Notification Bell */}
          <div className={hasActions ? 'flex shrink-0 items-center gap-1.5' : 'contents'}>
            <div
              ref={setActionsSlot}
              className={hasActions ? 'console-topbar-actions flex items-center gap-1.5' : 'hidden'}
            />

            {hasActions ? (
              <span
                className="mx-0.5 hidden h-4 w-px shrink-0 sm:block"
                style={{ backgroundColor: 'var(--op-border)' }}
                aria-hidden="true"
              />
            ) : null}

            <div className="op-topbar-utilities flex items-center gap-0.5">
              <MailNotificationPopover reducedMotion={reducedMotion} />
            </div>
          </div>
        </header>

        {/* Scrollable Workspace Content */}
        <main
          ref={mainRef}
          onScroll={() => { scrolled.current.main = true; }}
          className={
            flush || (!hasPageTopbar && activeId === 'overview')
              ? 'yuond-workspace-scroll flex w-full flex-1 flex-col lg:min-h-0 lg:overflow-y-auto'
              : 'yuond-workspace-scroll w-full flex-1 px-3 py-4 sm:px-6 sm:py-5 lg:min-h-0 lg:overflow-y-auto lg:px-6 lg:py-5'
          }
        >
          {children}
        </main>
      </div>
    </div>
  );
  return <AlertHistory key={sessionGen}>{frame}</AlertHistory>;
}
