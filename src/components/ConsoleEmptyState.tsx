import type { ReactNode } from 'react';

interface ConsoleEmptyStateProps {
  icon: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}

export function ConsoleEmptyState({
  icon,
  title,
  description,
  actions,
}: ConsoleEmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center">
      <span
        className="grid size-12 shrink-0 place-items-center rounded-[14px] border border-[var(--op-border)] bg-[var(--op-tint)] text-[var(--op-accent)]"
        aria-hidden="true"
      >
        {icon}
      </span>
      <div className="min-w-0 max-w-[400px] space-y-1 text-balance [overflow-wrap:anywhere]">
        <p className="text-[13.5px] font-semibold" style={{ color: 'var(--op-text-1)' }}>
          {title}
        </p>
        {description ? (
          <p className="text-[12px] leading-relaxed" style={{ color: 'var(--op-text-3)' }}>
            {description}
          </p>
        ) : null}
      </div>
      {actions ? (
        <div className="mt-0.5 flex flex-wrap items-center justify-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}
