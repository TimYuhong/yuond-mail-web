import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

export interface TopbarConfig {
  /** 可选前置返回按钮/面包屑父级，如 AccountDetailPage 的返回「主号管理」 */
  leading?: ReactNode;
  /** 当前页面标题（显示在顶栏左侧） */
  title: ReactNode;
  /** 标题旁的紧凑计数/状态徽章（如 "283"、"实时推送在线"、"防误删隔离 · 34 个"） */
  badge?: ReactNode;
  /** 顶栏右侧页面级操作区（分段切换、刷新、新建、主按钮等，紧邻通知铃铛与主题按钮左侧） */
  actions?: ReactNode;
  /**
   * 当页面采用「全幅无缝工作表」（AliasesPage / LogsPage / AuditPage）时设为 true：
   * AppShell 将移除 <main> 的桌面端外内边距（px-6 py-5），让页面的筛选条/表格/吸底分页直抵大面板边缘。
   */
  flush?: boolean;
}

interface TopbarRegistration {
  flush: boolean;
  hasActions: boolean;
}

interface TopbarContextValue {
  leftEl: HTMLDivElement | null;
  actionsEl: HTMLDivElement | null;
  setLeftSlot: (el: HTMLDivElement | null) => void;
  setActionsSlot: (el: HTMLDivElement | null) => void;
  register: (id: string, entry: TopbarRegistration) => void;
  unregister: (id: string) => void;
  hasPageTopbar: boolean;
  hasActions: boolean;
  flush: boolean;
}

const TopbarContext = createContext<TopbarContextValue | null>(null);

export function TopbarProvider({ children }: { children: ReactNode }) {
  const [leftEl, setLeftEl] = useState<HTMLDivElement | null>(null);
  const [actionsEl, setActionsEl] = useState<HTMLDivElement | null>(null);
  const [entries, setEntries] = useState<Map<string, TopbarRegistration>>(() => new Map());

  const setLeftSlot = useCallback((el: HTMLDivElement | null) => {
    setLeftEl((prev) => (prev === el ? prev : el));
  }, []);

  const setActionsSlot = useCallback((el: HTMLDivElement | null) => {
    setActionsEl((prev) => (prev === el ? prev : el));
  }, []);

  const register = useCallback((id: string, next: TopbarRegistration) => {
    setEntries((prev) => {
      const existing = prev.get(id);
      if (
        existing &&
        existing.flush === next.flush &&
        existing.hasActions === next.hasActions
      ) {
        return prev;
      }
      const updated = new Map(prev);
      updated.set(id, next);
      return updated;
    });
  }, []);

  const unregister = useCallback((id: string) => {
    setEntries((prev) => {
      if (!prev.has(id)) return prev;
      const updated = new Map(prev);
      updated.delete(id);
      return updated;
    });
  }, []);

  const { hasPageTopbar, hasActions, flush } = useMemo(() => {
    let flush = false;
    let hasActions = false;
    entries.forEach((entry) => {
      if (entry.flush) flush = true;
      if (entry.hasActions) hasActions = true;
    });
    return {
      hasPageTopbar: entries.size > 0,
      hasActions,
      flush,
    };
  }, [entries]);

  // A route change normally unregisters one toolbar and registers another
  // with identical slots. Don't invalidate the whole shell a second time.
  const value = useMemo<TopbarContextValue>(
    () => ({
      leftEl,
      actionsEl,
      setLeftSlot,
      setActionsSlot,
      register,
      unregister,
      hasPageTopbar,
      hasActions,
      flush,
    }),
    [leftEl, actionsEl, setLeftSlot, setActionsSlot, register, unregister, hasPageTopbar, hasActions, flush]
  );

  return <TopbarContext.Provider value={value}>{children}</TopbarContext.Provider>;
}

export function useTopbarShell() {
  const ctx = useContext(TopbarContext);
  if (!ctx) {
    throw new Error('useTopbarShell must be used inside TopbarProvider');
  }
  return {
    setLeftSlot: ctx.setLeftSlot,
    setActionsSlot: ctx.setActionsSlot,
    hasPageTopbar: ctx.hasPageTopbar,
    hasActions: ctx.hasActions,
    flush: ctx.flush,
  };
}

/**
 * 声明式一体顶栏注入组件：
 * 通过 DOM Slot + React createPortal 直接将 leading / title / badge / actions 渲染至
 * AppShell 52px 顶栏插槽中，杜绝把 JSX 存入 Context state 引发的重渲染循环，
 * 并在页面卸载时自动清理 flush 与注册状态。
 */
export function PageTopbar({ leading, title, badge, actions, flush = false }: TopbarConfig): ReactNode {
  const ctx = useContext(TopbarContext);
  const instanceId = useId();
  const isFlush = Boolean(flush);
  const hasActions = actions !== null && actions !== undefined && actions !== false;

  const register = ctx?.register;
  const unregister = ctx?.unregister;

  useLayoutEffect(() => {
    if (!register || !unregister) return;
    register(instanceId, { flush: isFlush, hasActions });
    return () => {
      unregister(instanceId);
    };
  }, [instanceId, isFlush, hasActions, register, unregister]);

  if (!ctx) return null;

  const leftPortal = ctx.leftEl
    ? createPortal(
        <div className="flex min-w-0 flex-1 items-center gap-2" data-leading={leading ? true : undefined}>
          {leading ? <div className="flex shrink-0 items-center">{leading}</div> : null}
          <h1
            tabIndex={-1}
            title={typeof title === 'string' ? title : undefined}
            className="min-w-0 flex-initial truncate text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]"
          >
            {title}
          </h1>
          {badge ? <div className="hidden shrink-0 items-center lg:flex">{badge}</div> : null}
        </div>,
        ctx.leftEl
      )
    : null;

  const actionsPortal =
    ctx.actionsEl && hasActions
      ? createPortal(
          <div className="flex shrink-0 items-center gap-1.5">{actions}</div>,
          ctx.actionsEl
        )
      : null;

  return (
    <>
      {leftPortal}
      {actionsPortal}
    </>
  );
}
