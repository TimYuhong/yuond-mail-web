import { memo, useLayoutEffect, useState, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide';
import { canonicalD } from 'morphicons/dom';
import { MailOpen, Pencil, Star } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { TableCell } from '@/components/ui/table';
import { MailActiveBackground } from '@/components/MailActiveBackground';
import { TooltipContent } from '@/components/ui/tooltip';
import { DropdownMenuLabel, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { formatShortTime, formatUnreadCount } from '@/lib/format';
import type { AliasItem, VaultItem } from '@/lib/types';
import { InlineCopyButton } from './InlineCopyButton';
import { MailRowTooltip } from './MailRowOverlays';
import MorphIcon from '@/components/MorphIcon';

// Table rows can only contain cells. The background belongs to the positioned
// row, while its first cell hosts the motion node without changing tab order.
export function MailboxCheckCell({ address, checked, expanded, disabled, onChange }: {
  address: string;
  checked: boolean;
  expanded: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <TableCell className="mail-col-check">
      {expanded && <MailActiveBackground scope="mailbox" />}
      <label className="-mx-2 flex min-h-9 cursor-pointer items-center px-2">
        <Checkbox tableRow disabled={disabled} checked={checked} onCheckedChange={value => onChange(value === true)}
          aria-label={`选择 ${address}`} />
      </label>
    </TableCell>
  );
}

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
            className="h-auto min-w-0 max-w-full shrink justify-start gap-0 px-0.5 py-0 text-left text-sm leading-snug font-semibold text-[var(--op-text-1)]"
            style={{ fontFamily: 'var(--ds-font-mono)' }}
            onClick={() => onCopy(address)}
            aria-label={address}
            dir="ltr"
          >
            <MailboxAddress address={address} />
          </Button>
          <TooltipContent className="max-w-[min(320px,calc(100vw-24px))] break-all">
            <bdi dir="ltr" className="block">{address}</bdi>
            <span className="block text-[length:var(--ds-font-xs)] opacity-70">点击复制完整地址</span>
          </TooltipContent>
        </MailRowTooltip>
        {unread > 0 && (
          <span className="op-unread-pill" title={`${unread} 封未读`}>
            {formatUnreadCount(unread)} 封未读
          </span>
        )}
      </div>
      {label && <span className="mail-address-label truncate px-0.5 text-[var(--op-text-3)]" title={label}>{label}</span>}
      {children}
    </div>
  );
}

export function MailboxNoteCell({ label, value, onEdit, disabled }: {
  label: '用途' | '标签';
  value?: string;
  onEdit: () => void;
  disabled?: boolean;
}) {
  return (
    <TableCell className="mail-col-note">
      <button type="button" disabled={disabled} onClick={onEdit}
        title={value || undefined} aria-label={value ? `编辑${label} ${value}` : `添加${label}`}
        className="group inline-flex max-w-full items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[var(--op-text-2)] transition-colors hover:bg-[var(--op-hover)] hover:text-[var(--op-text-1)]">
        <span className="truncate">{value || <span className="text-[var(--op-text-3)]">添加{label}</span>}</span>
        <Pencil className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-70 group-focus-visible:opacity-70"
          strokeWidth={1.7} />
      </button>
    </TableCell>
  );
}

type MailboxLayout = 'alias' | 'account' | 'vault';

export function MailboxOtpButton(props: { value: string } | { resolveValue: () => Promise<string | null> }) {
  return <InlineCopyButton {...props} variant="outline" label="复制取码" text="取码" className="mail-otp-action" />;
}

export function MailboxVaultButton({ onClick }: { onClick: () => void }) {
  return (
    <MailRowTooltip>
      <Button type="button" variant="outline" size="icon-xs" className="mail-vault-action"
        onClick={onClick} aria-label="收藏为自用">
        <Star className="size-3.5" strokeWidth={1.7} />
      </Button>
      <TooltipContent>移入自用收藏</TooltipContent>
    </MailRowTooltip>
  );
}

// Render only inside the lazy menu. Touch users can inspect unabridged
// values even when a column has collapsed or a desktop tooltip is unavailable.
export function MailboxInfo({ item, account }: { item: AliasItem | VaultItem; account?: string }) {
  const note = 'note' in item ? item.note : '';
  return (
    <>
      <DropdownMenuLabel className="grid gap-1 py-2 text-xs font-normal text-[var(--op-text-2)] [overflow-wrap:anywhere]">
        <bdi dir="ltr" className="font-semibold text-[var(--op-text-1)]">{item.address}</bdi>
        {account && <span>主号 · {account}</span>}
        {note && <span>用途 · {note}</span>}
        {item.label && item.label.trim() !== note?.trim() && <span>标签 · {item.label}</span>}
        {'total' in item && <span>共 {item.total ?? 0} 封</span>}
        {typeof item.created_at === 'string' && item.created_at && <span>创建 · {formatShortTime(item.created_at)}</span>}
        {item.last_accessed_at && <span>调用 · {formatShortTime(item.last_accessed_at)}</span>}
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
    </>
  );
}

export function MailboxReadButton({ unread, onClick }: {
  layout: MailboxLayout;
  unread: number;
  onClick: () => void;
}) {
  const label = unread > 0 ? `查看邮件（${unread} 封未读）` : '查看邮件';
  return (
    <MailRowTooltip>
      <Button type="button" variant="outline" size="xs"
        className="mail-read-action" onClick={onClick} aria-label={label}>
        <MailOpen className="size-3" strokeWidth={1.75} />
        <span>读信</span>
      </Button>
      <TooltipContent>{label}</TooltipContent>
    </MailRowTooltip>
  );
}

// Use MorphIcon's exact resting path until the first preview. An inactive
// mailbox needs neither a spring driver nor a reduced-motion subscription.
const restingEye = (
  <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none"
    stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round"
    className="size-3.5">
    <path d={canonicalD(Eye)} />
  </svg>
);

const PreviewEye = memo(function PreviewEye({ expanded }: { expanded: boolean }) {
  const [active, setActive] = useState(expanded);
  useLayoutEffect(() => {
    if (expanded && !active) setActive(true);
  }, [expanded, active]);
  if (!expanded && !active) return restingEye;
  // Mount on the resting path, then animate into the first open state.
  return <MorphIcon icon={expanded && active ? EyeOff : Eye} size={14} className="size-3.5" strokeWidth={1.7} />;
});

export function MailboxPreviewButton({ rowId, aliasId, expanded, disabled, onToggle }: {
  layout: MailboxLayout;
  rowId: number;
  aliasId: number;
  expanded: boolean;
  disabled?: boolean;
  onToggle: (button: HTMLButtonElement) => void;
}) {
  const label = expanded ? '收起最新来信' : '预览最新来信';
  return (
    <MailRowTooltip>
      <Button type="button" variant="outline" size="icon-xs" disabled={disabled}
        className="mail-preview-action"
        id={`alias-preview-trigger-${rowId}`} aria-label={label} aria-expanded={expanded}
        aria-controls={expanded ? `latest-preview-${aliasId}` : undefined}
        onClick={(event) => onToggle(event.currentTarget)}>
        <PreviewEye expanded={expanded} />
      </Button>
      <TooltipContent>{label}（O）</TooltipContent>
    </MailRowTooltip>
  );
}
