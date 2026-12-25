import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTheme } from 'next-themes';
import {
  LayoutDashboard,
  Mail,
  Star,
  Layers,
  ShieldCheck,
  FileText,
  Settings,
  LogOut,
  Menu,
  Moon,
  PanelLeftOpen,
  Sun,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AnimatedThemeToggler } from '@/components/ui/animated-theme-toggler';
import {
  CommandCombobox,
  FloatingSidebar,
  NotificationPopover,
} from '@/design-system/patterns';
import { StatusPill } from './MailBadges';
import { useAuth } from '../context/AuthContext';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';

const SIDEBAR_STORAGE_KEY = 'yuond_mail_sidebar_collapsed';

export function AppShell({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { resolvedTheme, setTheme } = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const { sseConnected, unreadMap, notifications, openInbox, logout, session } = useAuth();
  const mainRef = useRef<HTMLElement | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);

  const vaultAccountParam =
    location.pathname === '/vault' ? new URLSearchParams(location.search).get('account') || '' : '';

  useEffect(() => {
    if (mainRef.current) {
      mainRef.current.scrollTop = 0;
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [location.pathname, vaultAccountParam]);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const handleCollapsedChange = (next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // ignore
    }
  };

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

  const navGroups = useMemo(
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
          { id: 'nav:/aliases', label: '全部隐私邮箱', meta: '筛选、复制短链、批量管理' },
          { id: 'nav:/vault', label: '自用收藏', meta: '按用途与主号分组隔离' },
          { id: 'nav:/accounts', label: '主号管理', meta: 'iCloud 与自定义域名接入' },
          { id: 'nav:/logs', label: '全部日志', meta: '运行日志、错误详情与筛选' },
          { id: 'nav:/audit', label: '操作审计', meta: '历史变更日志' },
          { id: 'nav:/settings', label: '设置与状态', meta: '修改密码、IDLE 与文档' },
        ],
      },
    ],
    []
  );

  const handleNavSelect = (id: string) => {
    const map: Record<string, string> = {
      overview: '/',
      aliases: '/aliases',
      vault: '/vault',
      accounts: '/accounts',
      logs: '/logs',
      audit: '/audit',
      settings: '/settings',
    };
    navigate(map[id] || '/');
    setMobileOpen(false);
  };

  const renderBrandHeader = ({
    collapsed: isCollapsed,
    toggleCollapsed,
  }: {
    collapsed: boolean;
    toggleCollapsed: () => void;
  }) =>
    isCollapsed ? (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={toggleCollapsed}
            aria-label="展开侧边栏"
            className="mx-auto"
          >
            <PanelLeftOpen className="size-4" strokeWidth={1.7} />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">展开侧边栏</TooltipContent>
      </Tooltip>
    ) : (
      <div className="flex items-center gap-2.5 pl-1.5">
        <div
          className="grid size-7 shrink-0 place-items-center rounded-[var(--ds-radius-control)]"
          style={{
            backgroundColor: 'var(--ds-text-primary)',
            color: 'var(--ds-text-inverse)',
          }}
        >
          <Mail className="size-3.5" strokeWidth={1.7} />
        </div>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold leading-tight">Yuond Mail</p>
          <p
            className="truncate text-[length:var(--ds-font-xs)] leading-tight"
            style={{ color: 'var(--ds-text-muted)' }}
          >
            Admin Console
          </p>
        </div>
      </div>
    );

  const renderSidebarFooter = ({ collapsed: isCollapsed }: { collapsed: boolean }) => (
    <div className="flex w-full items-center justify-between gap-2 px-1">
      {!isCollapsed ? (
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="size-2 shrink-0 rounded-[var(--ds-radius-pill)]"
            style={{
              backgroundColor: sseConnected ? 'var(--ds-accent-green)' : 'var(--ds-icon-muted)',
            }}
          />
          <span className="truncate text-xs" style={{ color: 'var(--ds-text-muted)' }}>
            {session?.admin?.username || 'admin'} · {sseConnected ? '实时在线' : '重连中'}
          </span>
        </div>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => logout()}
            aria-label="退出登录"
            className={isCollapsed ? 'mx-auto' : 'shrink-0'}
          >
            <LogOut className="size-4" strokeWidth={1.7} />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">退出登录</TooltipContent>
      </Tooltip>
    </div>
  );

  const contentOffsetClass = collapsed
    ? 'lg:pl-[calc(var(--ds-layout-sidebar-collapsed-width)+var(--yuond-shell-gap)*2)] lg:pr-[var(--yuond-shell-gap)]'
    : 'lg:pl-[calc(var(--ds-layout-sidebar-width)+var(--yuond-shell-gap)*2)] lg:pr-[var(--yuond-shell-gap)]';

  return (
    <div className="yuond-aurora-canvas min-h-dvh lg:h-dvh lg:overflow-hidden">
      {/* Desktop FloatingSidebar (original my-design-system pattern) */}
      <div className="hidden lg:block">
        <FloatingSidebar
          groups={navGroups}
          activeId={activeId}
          onSelect={handleNavSelect}
          collapsed={collapsed}
          onCollapsedChange={handleCollapsedChange}
          mode="fixed"
          offsetTop="var(--yuond-shell-gap)"
          layoutScope="yuond-admin-sidebar"
          ariaLabel="后台主导航"
          header={renderBrandHeader}
          footer={renderSidebarFooter}
        />
      </div>

      {/* Mobile navigation Sheet (original my-design-system primitive) */}
      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className="w-[calc(var(--ds-layout-sidebar-width)+var(--ds-space-4))] p-3"
          style={{
            backgroundColor: 'var(--ds-surface-card)',
            borderColor: 'var(--ds-border-default)',
          }}
        >
          <SheetTitle className="sr-only">后台导航菜单</SheetTitle>
          <FloatingSidebar
            groups={navGroups}
            activeId={activeId}
            onSelect={handleNavSelect}
            mode="embedded"
            collapsible={false}
            layoutScope="yuond-mobile-sidebar"
            ariaLabel="移动端导航"
            header={renderBrandHeader}
            footer={renderSidebarFooter}
            className="w-full"
          />
        </SheetContent>
      </Sheet>

      {/* Main Content Area: symmetric static floating workspace shell on lg+, edge-to-edge sticky header on < lg */}
      <div
        className={`min-h-dvh transition-[padding] duration-[var(--ds-duration-normal)] ease-out lg:h-full lg:min-h-0 lg:overflow-hidden lg:py-[var(--yuond-shell-gap)] ${contentOffsetClass}`}
      >
        <div className="yuond-workspace-shell flex min-h-dvh flex-col lg:h-full lg:min-h-0 lg:overflow-hidden">
          <header
            className="sticky top-0 z-[var(--ds-z-sticky)] flex h-[var(--ds-layout-sidebar-header-height)] shrink-0 items-center justify-between gap-3 border-b px-3 sm:px-6 lg:static lg:z-auto lg:px-6"
            style={{
              backgroundColor: 'var(--ds-surface-card)',
              borderColor: 'var(--ds-border-default)',
            }}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="lg:hidden"
                onClick={() => setMobileOpen(true)}
                aria-label="打开导航"
              >
                <Menu className="size-4" strokeWidth={1.7} />
              </Button>

              <div className="w-full max-w-xs">
                <CommandCombobox
                  groups={commandGroups}
                  placeholder="跳转页面或功能…"
                  shortcutHint="Ctrl K"
                  enableShortcut
                  ariaLabel="全局快捷导航"
                  onSelect={(item) => {
                    const target = item.id.replace(/^nav:/, '');
                    navigate(target === '/overview' ? '/' : target);
                  }}
                />
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <StatusPill tone="neutral" bordered className="max-sm:hidden">
                <span
                  className="size-1.5 rounded-[var(--ds-radius-pill)]"
                  style={{
                    backgroundColor: sseConnected ? 'var(--ds-accent-green)' : 'var(--ds-icon-muted)',
                  }}
                />
                {sseConnected ? 'SSE 实时' : '连接中'}
              </StatusPill>

              <NotificationPopover
                items={notifications}
                heading="实时新信推送"
                triggerLabel="查看实时新信通知"
                useAnimatedList={false}
                onItemSelect={(item) => {
                  if (item.address) openInbox(item.address, false);
                }}
              />

              {reducedMotion ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
                      aria-label="切换明暗主题"
                    >
                      {resolvedTheme === 'dark' ? (
                        <Sun className="size-4" strokeWidth={1.7} />
                      ) : (
                        <Moon className="size-4" strokeWidth={1.7} />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>切换明暗主题</TooltipContent>
                </Tooltip>
              ) : (
                <AnimatedThemeToggler
                  theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
                  onThemeChange={(next) => setTheme(next)}
                  aria-label="切换明暗主题"
                  title="切换明暗主题"
                  className="inline-flex size-8 cursor-pointer items-center justify-center rounded-[var(--ds-radius-control)] border border-transparent text-[var(--ds-text-subtle)] transition-colors hover:bg-[var(--ds-surface-hover)] hover:text-[var(--ds-text-primary)]"
                />
              )}
            </div>
          </header>

          <main
            ref={mainRef}
            className="yuond-workspace-scroll w-full flex-1 px-3 py-4 sm:px-6 sm:py-5 lg:min-h-0 lg:overflow-y-auto lg:px-6 lg:py-5"
          >
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
