import type { CSSProperties, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

type PillTone = 'neutral' | 'success' | 'warning' | 'danger' | 'blue' | 'gold' | 'info';
export type StatusDotTone = 'ok' | 'warn' | 'err' | 'muted';

const PILL_TONE_STYLES: Record<PillTone, CSSProperties> = {
  neutral: {
    backgroundColor: 'var(--op-recessed)',
    borderColor: 'var(--op-border)',
    color: 'var(--op-text-2)',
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
    backgroundColor: 'var(--op-recessed)',
    borderColor: 'var(--op-border)',
    color: 'var(--op-text-2)',
  },
  info: {
    backgroundColor: 'color-mix(in srgb, var(--mail-info) 11%, var(--op-sheet))',
    color: 'var(--mail-info)',
  },
  gold: {
    backgroundColor: 'var(--ds-accent-gold-soft)',
    borderColor: 'var(--ds-status-warning-border)',
    color: 'var(--ds-status-warning-text)',
  },
};

const DOT_TONE_CLASS: Record<StatusDotTone, string> = {
  ok: 'is-ok',
  warn: 'is-warn',
  err: 'is-err',
  muted: '',
};

const DOT_LABEL_COLOR: Record<StatusDotTone, string> = {
  ok: 'var(--op-text-2)',
  warn: 'var(--op-status-warn-text)',
  err: 'var(--op-status-err-text)',
  muted: 'var(--op-text-3)',
};

export function StatusDot({
  tone = 'muted',
  label,
  pill = false,
  className = '',
}: {
  tone?: StatusDotTone;
  label?: ReactNode;
  pill?: boolean;
  className?: string;
}) {
  if (pill) {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11.5px] leading-tight font-medium tabular-nums ${className}`.trim()}
        style={{
          backgroundColor: 'var(--op-recessed)',
          borderColor: 'var(--op-border)',
          color: DOT_LABEL_COLOR[tone],
        }}
      >
        <span className={`op-status-dot ${DOT_TONE_CLASS[tone]}`.trim()} aria-hidden="true" />
        {label ? <span>{label}</span> : null}
      </span>
    );
  }

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] leading-tight font-medium tabular-nums ${className}`.trim()}
      style={{ color: DOT_LABEL_COLOR[tone] }}
    >
      <span className={`op-status-dot ${DOT_TONE_CLASS[tone]}`.trim()} aria-hidden="true" />
      {label ? <span>{label}</span> : null}
    </span>
  );
}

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
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--ds-radius-pill)] px-2 py-0.5 text-[length:var(--ds-font-xs)] leading-tight font-medium tabular-nums ${bordered ? 'border' : ''} ${className}`.trim()}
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
      className={`inline-flex h-[17px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-[10px] leading-none font-semibold tabular-nums ${className}`.trim()}
      style={{
        backgroundColor: 'var(--op-text-1)',
        color: 'var(--op-sheet)',
      }}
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
  let tone: StatusDotTone = 'muted';
  let label = '已停用';
  let tooltip = '';

  if (!enabled && errorText === 'APPLE_ALIAS_CONFIRMATION_PENDING') {
    tone = 'warn';
    label = '等待目录确认';
    tooltip = '等待 Apple 目录确认';
  } else if (!enabled) {
    tone = 'muted';
    label = '已停用';
  } else if (status === 'ok') {
    tone = 'ok';
    label = '正常';
  } else if (status === 'error') {
    tone = 'err';
    label = '同步异常';
    tooltip = errorText;
  } else {
    tone = 'warn';
    label = '待同步';
    tooltip = '等待首次同步，收到新邮件或同步成功后将自动更新状态';
  }

  const indicator = <StatusDot tone={tone} label={label} />;

  if (!tooltip) return indicator;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex cursor-help">{indicator}</span>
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
            className="h-auto max-w-full justify-start whitespace-normal break-all px-0.5 py-0 text-left text-[12.5px] leading-snug font-medium text-[var(--op-text-1)] sm:max-w-[320px] sm:truncate sm:whitespace-nowrap sm:break-normal lg:max-w-[380px]"
            style={{ fontFamily: 'var(--ds-font-mono)' }}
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
          className="truncate px-0.5 text-[11.5px]"
          style={{ color: 'var(--op-text-3)' }}
        >
          {label}
        </span>
      ) : null}
    </div>
  );
}
