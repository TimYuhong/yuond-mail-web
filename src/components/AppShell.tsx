import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTheme } from 'next-themes';
import { animate, motion, useMotionValue } from 'motion/react';
import {
  EyeOff,
  FileText,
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
  ShieldCheck,
  Star,
  Sun,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { rememberOverlayTrigger } from './ui/use-overlay-focus';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CommandCombobox } from '@/design-system/patterns';
import { MailNotificationPopover } from './MailNotificationPopover';
import { YuondMark } from './YuondMark';
import { InlineCopyButton } from './InlineCopyButton';
import { MailIslandSurface } from './MailIslandSurface';
import { StatusDot } from './MailBadges';
import { useAuth } from '../context/AuthContext';
import { useTopbarShell } from '../context/TopbarContext';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import './app-shell-r51.css';

const PRIVACY_KEY = 'yuond_mail_hide_notification_details';
const SIDEBAR_STORAGE_KEY = 'yuond_mail_sidebar_collapsed';
const NAV_HOVER_SPRING = { type: 'spring' as const, stiffness: 420, damping: 32, mass: 0.5 };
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
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  badge?: string;
}

interface NavGroupDef {
  label: string;
  items: NavItemDef[];
}

function getFallbackRouteTitle(pathname: string): string {
  if (pathname.startsWith('/aliases')) return '全部隐私邮箱';
  if (pathname.startsWith('/vault')) return '自用收藏';
  if (pathname.startsWith('/accounts/')) return '主号详情';
  if (pathname.startsWith('/accounts')) return '主号管理';
  if (pathname.startsWith('/logs')) return '全部日志';
  if (pathname.startsWith('/audit')) return '操作审计';
  if (pathname.startsWith('/settings')) return '设置与状态';
  return '总览';
}

type SidebarVariant = 'desktop' | 'collapsed' | 'mobile';

interface SidebarNavProps {
  navGroups: NavGroupDef[];
  activeId: string;
  variant: SidebarVariant;
  reducedMotion: boolean;
  onLinkClick?: React.MouseEventHandler<HTMLAnchorElement>;
}

interface NavPillGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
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
  reducedMotion,
  onLinkClick,
}: SidebarNavProps) {
  const isCollapsed = variant === 'collapsed';
  const isMobile = variant === 'mobile';
  const navRef = useRef<HTMLElement | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLAnchorElement>());
  const geometryRef = useRef(new Map<string, NavPillGeometry>());
  const hoveredIdRef = useRef<string | null>(null);
  const pillVisibleRef = useRef(false);
  const hoverX = useMotionValue(0);
  const hoverY = useMotionValue(0);
  const navScope = isMobile ? 'op-mobile-nav' : 'op-desktop-nav';

  const measureGeometry = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const navRect = nav.getBoundingClientRect();
    const next = new Map<string, NavPillGeometry>();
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
    const pill = pillRef.current;
    if (!hoveredId || !pillVisibleRef.current || !pill) return;
    const geometry = next.get(hoveredId);
    if (!geometry) return;
    const width = `${geometry.width}px`;
    const height = `${geometry.height}px`;
    if (pill.style.width !== width) pill.style.width = width;
    if (pill.style.height !== height) pill.style.height = height;
    hoverX.jump(geometry.x);
    hoverY.jump(geometry.y);
  }, [hoverX, hoverY]);

  useLayoutEffect(() => {
    measureGeometry();
    const nav = navRef.current;
    if (!nav) return undefined;

    const onGeometryChange = () => measureGeometry();
    window.addEventListener('resize', onGeometryChange);
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onGeometryChange) : null;
    observer?.observe(nav);

    let cancelled = false;
    document.fonts?.ready
      .then(() => {
        if (!cancelled) measureGeometry();
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      window.removeEventListener('resize', onGeometryChange);
      observer?.disconnect();
    };
  }, [variant, navGroups, measureGeometry]);

  useLayoutEffect(() => {
    if (hoveredIdRef.current !== activeId) return;
    hoveredIdRef.current = null;
    pillVisibleRef.current = false;
    hoverX.stop();
    hoverY.stop();
    if (pillRef.current) pillRef.current.style.opacity = '0';
  }, [activeId, hoverX, hoverY]);

  useEffect(() => {
    if (!reducedMotion) return;
    const hoveredId = hoveredIdRef.current;
    if (!hoveredId || !pillVisibleRef.current) return;
    const geometry = geometryRef.current.get(hoveredId);
    if (!geometry) return;
    hoverX.jump(geometry.x);
    hoverY.jump(geometry.y);
  }, [reducedMotion, hoverX, hoverY]);

  const hideHover = () => {
    hoveredIdRef.current = null;
    if (!pillVisibleRef.current) return;
    pillVisibleRef.current = false;
    hoverX.stop();
    hoverY.stop();
    if (pillRef.current) pillRef.current.style.opacity = '0';
  };

  const showHover = (id: string) => {
    if (isMobile || id === activeId) {
      hideHover();
      return;
    }
    if (pillVisibleRef.current && hoveredIdRef.current === id) return;

    let geometry = geometryRef.current.get(id);
    if (!geometry) {
      measureGeometry();
      geometry = geometryRef.current.get(id);
    }
    const pill = pillRef.current;
    if (!geometry || !pill) return;

    const wasVisible = pillVisibleRef.current;
    hoveredIdRef.current = id;
    const width = `${geometry.width}px`;
    const height = `${geometry.height}px`;
    if (pill.style.width !== width) pill.style.width = width;
    if (pill.style.height !== height) pill.style.height = height;

    if (!wasVisible || reducedMotion) {
      hoverX.jump(geometry.x);
      hoverY.jump(geometry.y);
    } else {
      animate(hoverX, geometry.x, NAV_HOVER_SPRING);
      animate(hoverY, geometry.y, NAV_HOVER_SPRING);
    }
    if (!wasVisible) {
      pillVisibleRef.current = true;
      pill.style.opacity = '1';
    }
  };

  return (
    <nav
      ref={navRef}
      aria-label={isMobile ? '移动端导航' : '后台主导航'}
      className={`relative flex-1 min-h-0 overflow-y-auto ${
        isCollapsed ? 'px-2 py-1' : 'px-2.5 py-1'
      }`}
      onPointerLeave={hideHover}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          hideHover();
        }
      }}
    >
      {!isMobile ? (
        <motion.span
          ref={pillRef}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 z-0 rounded-[8px] opacity-0 will-change-transform"
          style={{
            backgroundColor: 'var(--op-nav-hover-bg)',
            x: hoverX,
            y: hoverY,
          }}
        />
      ) : null}

      <div className={isCollapsed ? 'space-y-2' : 'space-y-3.5'}>
      {navGroups.map((group, groupIndex) => (
        <div key={group.label} className="space-y-0.5">
          {!isCollapsed ? (
            <div
              className="px-2.5 pt-1 pb-1 text-[11px] font-medium"
              style={{ color: 'var(--op-text-3)' }}
            >
              {group.label}
            </div>
          ) : groupIndex > 0 ? (
            <div
              className="mx-2 my-2 h-px"
              style={{ backgroundColor: 'var(--op-border-subtle)' }}
              aria-hidden="true"
            />
          ) : null}

          {group.items.map((item) => {
            const Icon = item.icon;
            const isActive = activeId === item.id;

            const link = (
              <Link
                key={item.id}
                to={item.id === 'overview' ? '/' : `/${item.id}`}
                ref={(el) => {
                  if (el) itemRefs.current.set(item.id, el);
                  else itemRefs.current.delete(item.id);
                }}
                aria-current={isActive ? 'page' : undefined}
                aria-label={isCollapsed ? item.label : undefined}
                onPointerEnter={(event) => {
                  if (!isMobile && event.pointerType === 'mouse') showHover(item.id);
                }}
                onFocus={() => {
                  if (!isMobile) showHover(item.id);
                }}
                onClick={onLinkClick}
                onKeyDown={handleSidebarLinkKeyDown}
                className={`group relative flex items-center rounded-[8px] text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--ds-border-focus)] ${
                  isCollapsed
                    ? 'mx-auto size-9 justify-center'
                    : 'h-[33px] w-full gap-2.5 px-2.5 text-[13px]'
                } ${
                  isActive
                    ? 'font-semibold text-[var(--op-text-1)]'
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
                    {!isCollapsed ? (
                      <span
                        className="absolute top-1/2 left-[3px] h-3.5 w-[2px] -translate-y-1/2 rounded-full"
                        style={{ backgroundColor: 'var(--op-text-1)' }}
                      />
                    ) : null}
                  </motion.span>
                ) : null}

                <Icon
                  className={`relative z-10 size-[15px] shrink-0 transition-colors ${
                    isActive
                      ? 'text-[var(--op-text-1)]'
                      : `text-[var(--op-text-3)] group-hover:text-[var(--op-text-1)]${
                          isMobile ? '' : ' group-focus:text-[var(--op-text-1)]'
                        }`
                  }`}
                  strokeWidth={isActive ? 1.9 : 1.7}
                />
                {!isCollapsed ? (
                  <>
                    <span className="relative z-10 min-w-0 flex-1 truncate">{item.label}</span>
                    {item.badge ? (
                      <span
                        className="relative z-10 inline-flex h-[18px] min-w-[22px] shrink-0 items-center justify-center rounded-full px-1.5 text-[10.5px] leading-none font-semibold tabular-nums"
                        style={{
                          backgroundColor: 'var(--op-text-1)',
                          color: 'var(--op-sheet)',
                        }}
                      >
                        {item.badge}
                      </span>
                    ) : null}
                  </>
                ) : item.badge ? (
                  <span
                    className="absolute top-1.5 right-1.5 z-10 size-[7px] rounded-full border"
                    style={{
                      backgroundColor: 'var(--op-text-1)',
                      borderColor: isActive ? 'var(--op-nav-active-bg)' : 'var(--op-sheet)',
                    }}
                    aria-hidden="true"
                  />
                ) : null}
              </Link>
            );

            if (!isCollapsed) return link;

            return (
              <Tooltip key={item.id}>
                <TooltipTrigger asChild>{link}</TooltipTrigger>
                <TooltipContent side="right">
                  {item.badge ? `${item.label} · ${item.badge} 封未读邮件` : item.label}
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      ))}
      </div>
    </nav>
  );
});

export function AppShell({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const { sseConnected, unreadMap, notifications, arrival, dismissArrival, openInbox, logout, session, sessionGen } = useAuth();
  const { setLeftSlot, setActionsSlot, hasPageTopbar, hasActions, flush } = useTopbarShell();

  const mainRef = useRef<HTMLElement | null>(null);
  const desktopSearchRef = useRef<HTMLInputElement | null>(null);
  const mobileSearchRef = useRef<HTMLInputElement | null>(null);
  const pendingDesktopSearchFocusRef = useRef(false);
  const pendingMobileSearchFocusRef = useRef(false);
  const themeRequest = useRef(0);
  const themeTransitioningRef = useRef(false);
  const themeAnimRef = useRef<Animation | null>(null);

  const [hideDetails, setHideDetails] = useState(() => {
    try {
      return localStorage.getItem(PRIVACY_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [mobileOpen, setMobileOpen] = useState(false);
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

  useEffect(() => {
    if (mainRef.current) {
      mainRef.current.scrollTop = 0;
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [location.pathname, vaultAccountParam]);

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
      const isDesktop = window.matchMedia('(min-width: 64rem)').matches;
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

  const totalUnread = useMemo(
    () => Object.values(unreadMap).reduce((sum, entry) => sum + (entry?.unread || 0), 0),
    [unreadMap]
  );

  const activeId = useMemo(() => {
    const p = location.pathname;
    if (p.startsWith('/aliases')) return 'aliases';
    if (p.startsWith('/vault')) return 'vault';
    if (p.startsWith('/accounts')) return 'accounts';
    if (p.startsWith('/logs')) return 'logs';
    if (p.startsWith('/audit')) return 'audit';
    if (p.startsWith('/settings')) return 'settings';
    return 'overview';
  }, [location.pathname]);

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
          {
            id: 'aliases',
            label: '全部邮箱',
            icon: Mail,
            badge: totalUnread > 0 ? (totalUnread > 99 ? '99+' : String(totalUnread)) : undefined,
          },
          { id: 'vault', label: '自用收藏', icon: Star },
          { id: 'accounts', label: '主号管理', icon: Layers },
        ],
      },
      {
        label: '系统',
        items: [
          { id: 'logs', label: '全部日志', icon: FileText },
          { id: 'audit', label: '操作审计', icon: ShieldCheck },
          { id: 'settings', label: '设置与状态', icon: Settings },
        ],
      },
    ],
    [totalUnread]
  );

  const commandGroups = useMemo(
    () => [
      {
        heading: '页面导航',
        items: [
          { id: 'nav:/overview', label: '总览', meta: 'KPI 与实时状态' },
          { id: 'nav:/aliases', label: '全部隐私邮箱', meta: '筛选与批量管理' },
          { id: 'nav:/vault', label: '自用收藏', meta: '按用途与主号隔离' },
          { id: 'nav:/accounts', label: '主号管理', meta: 'iCloud 与域名接入' },
          { id: 'nav:/logs', label: '全部日志', meta: '运行日志与筛选' },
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

  const handleCommandSelect = useCallback(
    (item: { id: string; label: string; meta?: string }) => {
      const target = item.id.replace(/^nav:/, '');
      navigate(target === '/overview' ? '/' : target);
      setMobileOpen(false);
    },
    [navigate]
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

  const renderQuietSidebarContent = (variant: SidebarVariant) => {
    const isCollapsed = variant === 'collapsed';
    const isMobile = variant === 'mobile';
    const onLinkClick = isMobile ? handleMobileLinkClick : undefined;
    const navScope = isMobile ? 'op-mobile-nav' : 'op-desktop-nav';

    return (
      <div className="flex h-full min-h-0 flex-col select-none">
        {/* Brand Row (aligned 52px hairline with right topbar) */}
        <div
          className={`flex h-[52px] shrink-0 items-center border-b ${
            isCollapsed ? 'justify-center px-2' : 'justify-between gap-2 px-3.5'
          }`}
          style={{ borderColor: 'var(--op-border-subtle)' }}
        >
          <Link
            to="/"
            onClick={onLinkClick}
            onKeyDown={handleSidebarLinkKeyDown}
            aria-label="Yuond Mail 返回总览"
            className="flex min-w-0 items-center gap-2.5 rounded-[8px] py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ds-border-focus)]"
          >
            <YuondMark size={28} className="shrink-0 text-[var(--op-brand-mark)]" />
            {!isCollapsed ? (
              <span translate="no" className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--op-text-1)]">
                Yuond Mail
              </span>
            ) : null}
          </Link>

          {!isCollapsed ? (
            <span
              className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold tracking-[0.06em] uppercase"
              style={{
                backgroundColor: 'var(--op-nav-hover-bg)',
                color: 'var(--op-text-3)',
              }}
            >
              CONSOLE
            </span>
          ) : null}
        </div>

        {/* Search Trigger / CommandCombobox */}
        <div
          className={
            isCollapsed ? 'flex shrink-0 justify-center px-2 pt-3 pb-2' : 'shrink-0 px-3 pt-3 pb-2'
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
                  className="inline-flex size-9 items-center justify-center rounded-[8px] border transition-colors hover:border-[var(--op-border-strong)]"
                  style={{
                    borderColor: 'var(--op-border)',
                    backgroundColor: 'var(--op-recessed)',
                    color: 'var(--op-text-2)',
                  }}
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
          variant={variant}
          reducedMotion={reducedMotion}
          onLinkClick={onLinkClick}
        />

        <button
          type="button"
          role="switch"
          aria-checked={hideDetails}
          aria-label="隐藏新信主题和验证码"
          title="共享屏幕时隐藏新信主题和验证码"
          className={`flex min-h-9 shrink-0 items-center gap-2 px-3.5 text-xs text-[var(--op-text-2)] hover:bg-[var(--op-recessed)] aria-checked:bg-[var(--op-recessed)] ${isCollapsed ? 'justify-center' : ''}`}
          onClick={() => {
            setHideDetails(!hideDetails);
            try {
              localStorage.setItem(PRIVACY_KEY, hideDetails ? '0' : '1');
            } catch {
              // Storage unavailable. Keep the preference for this session.
            }
          }}
        >
          <EyeOff size={15} aria-hidden="true" />
          {!isCollapsed && <>隐藏新信主题和验证码<span className="ml-auto">{hideDetails ? '开' : '关'}</span></>}
        </button>

        {/* Appearance 3-State Theme Switcher (System / Light / Dark) */}
        <div
          className={`shrink-0 border-t ${
            isCollapsed ? 'flex justify-center px-2 py-2' : 'flex items-center justify-between gap-2 px-3.5 py-2.5'
          }`}
          style={{ borderColor: 'var(--op-border-subtle)' }}
        >
          {isCollapsed ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={(e) => cycleThemeMode(e.currentTarget)}
                  aria-label={`切换外观（当前：${THEME_OPTIONS.find((o) => o.id === currentThemeMode)?.label}）`}
                  className="inline-flex size-8 items-center justify-center rounded-full border transition-colors hover:border-[var(--op-border-strong)] hover:text-[var(--op-text-1)]"
                  style={{
                    backgroundColor: 'var(--op-recessed)',
                    borderColor: 'var(--op-border)',
                    color: 'var(--op-text-2)',
                  }}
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
              <span className="inline-flex items-center gap-2 text-[12.5px] font-medium text-[var(--op-text-2)]">
                <Sun className="size-[15px] text-[var(--op-text-3)]" strokeWidth={1.7} />
                <span>外观</span>
              </span>

              <div
                role="radiogroup"
                aria-label="外观模式"
                className="inline-flex items-center rounded-full border p-[3px]"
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
                          className={`relative grid size-[26px] place-items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--ds-border-focus)] ${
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
                          <OptIcon className="relative z-10 size-[13.5px]" strokeWidth={1.75} />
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
              ? 'flex flex-col items-center gap-2 px-2 py-2.5'
              : 'flex items-center justify-between gap-2 px-3 py-2.5'
          }`}
          style={{ borderColor: 'var(--op-border-subtle)' }}
        >
          {isCollapsed ? (
            <>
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

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => logout()}
                    aria-label="退出登录"
                    className="inline-flex size-8 items-center justify-center rounded-[7px] text-[var(--op-text-3)] transition-colors hover:bg-[var(--op-nav-hover-bg)] hover:text-[var(--op-text-1)]"
                  >
                    <LogOut className="size-3.5" strokeWidth={1.75} />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">退出登录</TooltipContent>
              </Tooltip>
            </>
          ) : (
            <>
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

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => logout()}
                    aria-label="退出登录"
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-[7px] text-[var(--op-text-3)] transition-colors hover:bg-[var(--op-nav-hover-bg)] hover:text-[var(--op-text-1)]"
                  >
                    <LogOut className="size-3.5" strokeWidth={1.75} />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">退出登录</TooltipContent>
              </Tooltip>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="op-app-frame op-app-frame-r51" onClickCapture={rememberOverlayTrigger}>
      {/* Desktop Static Floating Sidebar Sheet (symmetric with right .op-sheet, zero jelly motion) */}
      <aside
        className={`op-sidebar-sheet op-sidebar-sheet-r51 hidden shrink-0 flex-col transition-[width] duration-200 ease-out lg:flex ${
          collapsed ? 'w-[64px]' : 'w-[232px]'
        }`}
      >
        {renderQuietSidebarContent(collapsed ? 'collapsed' : 'desktop')}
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
          className="w-[264px] max-w-[85vw] p-0"
          style={{
            backgroundColor: 'var(--op-sheet)',
            borderColor: 'var(--op-border)',
          }}
        >
          <SheetTitle className="sr-only">后台导航菜单</SheetTitle>
          {renderQuietSidebarContent('mobile')}
        </SheetContent>
      </Sheet>

      {/* Right Level 1 Elevated Main Workspace Sheet */}
      <div className="op-sheet op-sheet-r51 flex-1">
        {/* 52px Unified Topbar */}
        <header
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
                  className="hidden size-7 shrink-0 items-center justify-center rounded-[7px] text-[var(--op-text-2)] transition-colors hover:bg-[var(--op-recessed)] hover:text-[var(--op-text-1)] lg:inline-flex"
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

          {arrival && (
            <div className="op-mail-island-slot">
              <div
                key={arrival.id}
                className="op-mail-island"
                aria-label="新邮件"
                role="group"
              >
                <MailIslandSurface reducedMotion={reducedMotion} />
                <button
                  type="button"
                  className="op-arrival-open"
                  title={arrival.address}
                  aria-label={`查看 ${arrival.address} 的新邮件`}
                  onClick={() => {
                    openInbox(arrival.address);
                    dismissArrival();
                  }}
                >
                  <span className="op-arrival-seal" aria-hidden="true">
                    <Mail size={12} strokeWidth={2} />
                  </span>
                  <strong className="truncate">{hideDetails ? '新邮件' : arrival.sender || '新邮件'}</strong>
                  <span className="truncate">{hideDetails ? '主题已隐藏' : arrival.subject || arrival.address}</span>
                </button>
                {!hideDetails && arrival.otp && (
                  <>
                    <span className="op-arrival-code">{arrival.otp}</span>
                    <InlineCopyButton value={arrival.otp} label="复制验证码" />
                  </>
                )}
                <button type="button" className="op-arrival-close" aria-label="关闭新信提示" onClick={dismissArrival}>
                  <X className="size-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Right: <PageTopbar> Actions Portal + Divider + Notification Bell */}
          <div className="flex shrink-0 items-center gap-1.5">
            <div
              ref={setActionsSlot}
              className={hasActions ? 'flex items-center gap-1.5' : 'hidden'}
            />

            {hasActions ? (
              <span
                className="mx-0.5 hidden h-4 w-px shrink-0 sm:block"
                style={{ backgroundColor: 'var(--op-border)' }}
                aria-hidden="true"
              />
            ) : null}

            <div className="op-topbar-utilities flex items-center gap-0.5">
              <MailNotificationPopover
                key={sessionGen}
                items={notifications}
                hideDetails={hideDetails}
                openInbox={openInbox}
                reducedMotion={reducedMotion}
              />


            </div>
          </div>
        </header>

        {/* Scrollable Workspace Content */}
        <main
          ref={mainRef}
          className={
            flush
              ? 'yuond-workspace-scroll flex w-full flex-1 flex-col lg:min-h-0 lg:overflow-y-auto'
              : 'yuond-workspace-scroll w-full flex-1 px-3 py-4 sm:px-6 sm:py-5 lg:min-h-0 lg:overflow-y-auto lg:px-6 lg:py-5'
          }
        >
          {children}
        </main>
      </div>
    </div>
  );
}
