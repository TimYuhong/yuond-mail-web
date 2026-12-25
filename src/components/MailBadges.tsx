import type { CSSProperties, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

type PillTone = 'neutral' | 'success' | 'warning' | 'danger' | 'blue' | 'gold';

const PILL_TONE_STYLES: Record<PillTone, CSSProperties> = {
  neutral: {
    backgroundColor: 'var(--ds-surface-pill)',
    borderColor: 'var(--ds-border-default)',
    color: 'var(--ds-text-subtle)',
  },
  success: {
    backgroundColor: 'var(--ds-status-success-bg)',
    borderColor: 'var(--ds-status-success-border)',
    color: 'var(--ds-status-success-text)',
  },
  warning: {
    backgroundColor: 'var(--ds-status-warning-bg)',
    borderColor: 'var(--ds-status-warning-border)',
    color: 'var(--ds-status-warning-text)',
  },
  danger: {
    backgroundColor: 'var(--ds-status-danger-soft)',
    borderColor: 'var(--ds-status-danger-border)',
    color: 'var(--ds-status-danger-text)',
  },
  blue: {
    backgroundColor: 'var(--ds-accent-blue-soft)',
    borderColor: 'var(--ds-accent-blue-soft)',
    color: 'var(--ds-accent-blue)',
  },
  gold: {
    backgroundColor: 'var(--ds-accent-gold-soft)',
    borderColor: 'var(--ds-status-warning-border)',
    color: 'var(--ds-status-warning-text)',
  },
};

export function StatusPill({
  tone = 'neutral',
  bordered = false,
  className = '',
  children,
}: {
  tone?: PillTone;
  bordered?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--ds-radius-pill)] px-2 py-0.5 text-[length:var(--ds-font-xs)] leading-tight font-medium ${bordered ? 'border' : ''} ${className}`.trim()}
      style={PILL_TONE_STYLES[tone]}
    >
      {children}
    </span>
  );
}

export function UnreadBadge({ count, className = '' }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className={`inline-flex min-w-4 items-center justify-center rounded-[var(--ds-radius-pill)] px-1 text-[length:var(--ds-font-ring)] font-bold text-white tabular-nums ${className}`.trim()}
      style={{ backgroundColor: 'var(--ds-status-danger)' }}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

export function SyncStatusBadge({
  enabled,
  status,
  error = '',
}: {
  enabled: boolean;
  status?: string | null;
  error?: string | null;
}) {
  const errorText = (error || '').trim();
  let tone: PillTone = 'neutral';
  let label = '已停用';
  let tooltip = '';

  if (!enabled && errorText === 'APPLE_ALIAS_CONFIRMATION_PENDING') {
    tone = 'warning';
    label = '等待目录确认';
    tooltip = '等待 Apple 目录确认';
  } else if (!enabled) {
    tone = 'neutral';
    label = '已停用';
  } else if (status === 'ok') {
    tone = 'success';
    label = '正常';
  } else if (status === 'error') {
    tone = 'danger';
    label = '同步异常';
    tooltip = errorText;
  } else {
    tone = 'warning';
    label = '待同步';
    tooltip = '等待首次同步，收到新邮件或同步成功后将自动更新状态';
  }

  const pill = (
    <StatusPill tone={tone} bordered>
      {label}
    </StatusPill>
  );

  if (!tooltip) return pill;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex cursor-help">{pill}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-[320px] break-all">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

export function EmailAddressCell({
  address,
  label = '',
  onCopy,
  className = '',
}: {
  address: string;
  label?: string;
  onCopy: (address: string) => void;
  className?: string;
}) {
  return (
    <div className={`flex min-w-0 flex-col ${className}`.trim()}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto max-w-[240px] justify-start truncate px-0.5 py-0 text-left text-[length:var(--ds-font-menu)] font-medium sm:max-w-[320px] lg:max-w-[380px]"
            style={{ fontFamily: 'var(--ds-font-prose)' }}
            onClick={() => onCopy(address)}
          >
            {address}
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-[320px] break-all">
          <span className="block">{address}</span>
          <span className="block text-[length:var(--ds-font-xs)] opacity-70">点击复制</span>
        </TooltipContent>
      </Tooltip>
      {label ? (
        <span
          className="truncate px-0.5 text-[length:var(--ds-font-xs)]"
          style={{ color: 'var(--ds-text-muted)' }}
        >
          {label}
        </span>
      ) : null}
    </div>
  );
}
