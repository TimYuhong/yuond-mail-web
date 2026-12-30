import type { ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide';
import { MailOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TooltipContent } from '@/components/ui/tooltip';
import { MailRowTooltip } from './MailRowOverlays';
import MorphIcon from '@/components/MorphIcon';

// Preserve the domain as the local part shrinks. The parent supplies the flex row.
export function MailboxAddress({ address }: { address: string }) {
  const at = address.lastIndexOf('@');
  return (
    <>
      <span className="truncate">{at > 0 ? address.slice(0, at) : address}</span>
      {at > 0 && (
        <span className={at > 6 ? 'truncate shrink-0 max-w-[calc(100%-6ch)]' : 'truncate'}>
          {address.slice(at)}
        </span>
      )}
    </>
  );
}

export function EmailAddressCell({
  address, label, unread = 0, onCopy, className = '', children,
}: {
  address: string;
  label?: string;
  unread?: number;
  onCopy: (address: string) => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={`mail-address-cell flex min-w-0 flex-col ${className}`.trim()}>
      <div className="mail-address-line flex min-w-0 items-center gap-1.5">
        <MailRowTooltip>
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto min-w-0 max-w-full shrink justify-start gap-0 px-0.5 py-0 text-left text-[12.5px] leading-snug font-semibold text-[var(--op-text-1)]"
            style={{ fontFamily: 'var(--ds-font-mono)' }}
            onClick={() => onCopy(address)}
            aria-label={address}
            dir="ltr"
          >
            <MailboxAddress address={address} />
          </Button>
          <TooltipContent className="max-w-[320px] break-all">
            <span className="block">{address}</span>
            <span className="block text-[length:var(--ds-font-xs)] opacity-70">点击复制完整地址</span>
          </TooltipContent>
        </MailRowTooltip>
        {unread > 0 && <span className="op-unread-pill">{unread > 99 ? '99+' : unread} 封未读</span>}
      </div>
      {label && <span className="mail-address-label mt-0.5 truncate px-0.5 text-[11.5px] text-[var(--op-text-3)]" title={label}>{label}</span>}
      {children}
    </div>
  );
}

const readStyles = {
  alias: 'aliases-r51-action',
  account: 'h-9 gap-1 px-2 text-[11.5px] sm:h-[26px]',
  vault: 'vault-row-action',
};

export function MailboxReadButton({ layout, unread, onClick }: {
  layout: keyof typeof readStyles;
  unread: number;
  onClick: () => void;
}) {
  const label = unread > 0 ? `查看邮件（${unread} 封未读）` : '查看邮件';
  return (
    <MailRowTooltip>
      <Button type="button" variant="outline" size={layout === 'alias' ? 'icon-xs' : 'xs'}
        className={`mail-read-action ${readStyles[layout]}`} onClick={onClick} aria-label={label}>
        <MailOpen className="size-3" strokeWidth={1.75} />
        <span className={layout === 'alias' ? 'max-[419px]:sr-only md:sr-only' : undefined}>读信</span>
      </Button>
      <TooltipContent>{label}</TooltipContent>
    </MailRowTooltip>
  );
}

export function MailboxPreviewButton({ layout, rowId, aliasId, expanded, disabled, onToggle }: {
  layout: keyof typeof readStyles | 'history';
  rowId: number;
  aliasId: number;
  expanded: boolean;
  disabled?: boolean;
  onToggle: (button: HTMLButtonElement) => void;
}) {
  const history = layout === 'history';
  const label = (expanded ? '收起' : '预览') + (history ? '邮件' : '最新来信');
  return (
    <MailRowTooltip>
      <Button type="button" variant={history ? 'ghost' : 'outline'} size="icon-xs" disabled={disabled}
        className={history ? 'history-preview-trigger' : layout === 'alias' ? 'aliases-r51-action size-8' : 'vault-preview-action'}
        id={history ? `history-preview-trigger-${aliasId}-${rowId}` : `alias-preview-trigger-${rowId}`} aria-label={label} aria-expanded={expanded}
        aria-controls={expanded ? (history ? `history-preview-${aliasId}-${rowId}` : `latest-preview-${aliasId}`) : undefined}
        onClick={(event) => onToggle(event.currentTarget)}>
        <MorphIcon icon={expanded ? EyeOff : Eye} size={14} className="size-3.5" strokeWidth={1.7} />
      </Button>
      <TooltipContent>{label}{(layout === 'alias' || layout === 'account') && '（O）'}</TooltipContent>
    </MailRowTooltip>
  );
}
