import { memo, type KeyboardEvent } from 'react';
import {
  Copy,
  KeyRound,
  Link2,
  MailOpen,
  MoreHorizontal,
  Pencil,
  Star,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { TableCell, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { InlineCopyButton } from './InlineCopyButton';
import { SyncStatusBadge } from './MailBadges';
import {
  formatImapExportLine,
  formatLegacyDirectLink,
  formatShortTime,
  hasImapCredentials,
  hasLegacyDirectLink,
} from '../lib/format';
import type { AliasItem } from '../lib/types';

type RotateMode = 'key' | 'credentials';

export interface AccountAliasRowProps {
  item: AliasItem;
  unread: number;
  checked: boolean;
  batchBusy: boolean;
  rowIndex: number;
  groupKey: string;
  groupTotal: number;
  onToggle: (id: number, checked: boolean) => void;
  onOpenInbox: (address: string, isVaulted?: boolean) => void;
  onCopy: (text: string, label?: string) => Promise<void>;
  onToggleEnabled: (item: AliasItem) => void;
  onSelectLabel: (item: AliasItem) => void;
  onSelectVault: (item: AliasItem) => void;
  onSelectDelete: (item: AliasItem) => void;
  onRotate: (item: AliasItem, mode: RotateMode) => void;
  onCopyMenuLink: (item: AliasItem, kind: 'otp' | 'view') => Promise<void> | void;
  onGetLinkCopyValue: (item: AliasItem, kind: 'otp' | 'view') => Promise<string | null>;
  onRowKeyDown: (
    event: KeyboardEvent<HTMLTableRowElement>,
    item: AliasItem,
    groupKey: string,
    rowIndex: number,
    groupTotal: number
  ) => void;
}

export const AccountAliasRow = memo(function AccountAliasRow({
  item,
  unread,
  checked,
  batchBusy,
  rowIndex,
  groupKey,
  groupTotal,
  onToggle,
  onOpenInbox,
  onCopy,
  onToggleEnabled,
  onSelectLabel,
  onSelectVault,
  onSelectDelete,
  onRotate,
  onCopyMenuLink,
  onGetLinkCopyValue,
  onRowKeyDown,
}: AccountAliasRowProps) {
  const imapReady = hasImapCredentials(item);
  const legacyReady = hasLegacyDirectLink(item);
  return (
    <TableRow
      tabIndex={0}
      aria-label={`邮箱 ${item.address}`}
      data-alias-id={item.id}
      onKeyDown={(event) => onRowKeyDown(event, item, groupKey, rowIndex, groupTotal)}
      data-state={checked ? 'selected' : undefined}
      data-unread={unread > 0 ? 'true' : undefined}
    >
      <TableCell className="mail-col-check pl-4 sm:pl-5">
        <label className="-mx-2 flex min-h-9 cursor-pointer items-center px-2">
          <Checkbox
            disabled={batchBusy}
            checked={checked}
            onCheckedChange={(v) => onToggle(item.id, v === true)}
            aria-label={`选择 ${item.address}`}
          />
        </label>
      </TableCell>
      <TableCell className="mail-col-address">
        <div className="mail-address-cell flex min-w-0 flex-col">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="h-auto max-w-full justify-start px-0.5 py-0 text-left text-[12.5px] leading-snug font-semibold text-[var(--op-text-1)]"
                  style={{ fontFamily: 'var(--ds-font-mono)' }}
                  onClick={() => onCopy(item.address, '邮箱地址已复制')}
                >
                  <span className="truncate">{item.address}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent className="max-w-[320px] break-all">
                <span className="block">{item.address}</span>
                <span className="block text-[length:var(--ds-font-xs)] opacity-70">
                  点击复制
                </span>
              </TooltipContent>
            </Tooltip>
            {unread > 0 ? (
              <span className="op-unread-pill">
                {unread > 99 ? '99+' : unread} 封未读
              </span>
            ) : null}
          </div>
          {item.label ? (
            <span className="mt-0.5 truncate px-0.5 text-[11.5px] text-[var(--op-text-3)] lg:hidden">
              {item.label}
            </span>
          ) : null}
        </div>
      </TableCell>
      <TableCell className="mail-col-note max-w-[200px]">
        <button
          type="button"
          onClick={() => onSelectLabel(item)}
          className="group inline-flex max-w-full items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[12px] text-[var(--op-text-2)] transition-colors hover:bg-[var(--op-hover)] hover:text-[var(--op-text-1)]"
        >
          <span className="truncate">
            {item.label || (
              <span className="text-[var(--op-text-3)]">添加标签</span>
            )}
          </span>
          <Pencil
            className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-70"
            strokeWidth={1.7}
          />
        </button>
      </TableCell>
      <TableCell className="mail-col-latest mail-col-time">
        {formatShortTime(item.latest_received_at)}
      </TableCell>
      <TableCell className="mail-col-status">
        <SyncStatusBadge
          enabled={item.enabled}
          status={item.last_sync_status}
          error={item.last_sync_error}
        />
      </TableCell>
      <TableCell className="mail-col-enabled">
        <Switch
          checked={item.enabled}
          onCheckedChange={() => onToggleEnabled(item)}
          aria-label={`${item.enabled ? '停用' : '启用'} ${item.address}`}
        />
      </TableCell>
      <TableCell className="mail-col-actions pr-4 sm:pr-5">
        <div className="mail-actions">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="mail-read-action h-9 gap-1 px-2 text-[11.5px] sm:h-[26px]"
                onClick={() => onOpenInbox(item.address, false)}
                aria-label={
                  unread > 0
                    ? `查看邮件（${unread} 封未读）`
                    : '查看邮件'
                }
              >
                <MailOpen className="size-3" strokeWidth={1.75} />
                <span>读信</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {unread > 0
                ? `查看邮件（${unread} 封未读）`
                : '查看邮件'}
            </TooltipContent>
          </Tooltip>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="h-9 gap-1 px-2 text-[11.5px] sm:hidden"
            aria-label="复制邮箱地址"
            onClick={() => void onCopy(item.address, '邮箱地址已复制')}
          >
            <Copy className="size-3" />复制
          </Button>
          <InlineCopyButton
            variant="outline"
            className="mail-action-wide h-[26px] gap-1 px-2 text-[11.5px]"
            resolveValue={() => onGetLinkCopyValue(item, 'otp')}
            label="复制取码"
            text="取码"
          />
          <InlineCopyButton
            variant="outline"
            className="mail-action-wide h-[26px] gap-1 px-2 text-[11.5px]"
            resolveValue={() => onGetLinkCopyValue(item, 'view')}
            label="复制查看链接"
            text="查看链接"
          />
          {imapReady ? (
            <InlineCopyButton
              variant="outline"
              className="hidden h-[26px] gap-1 px-2 text-[11.5px] min-[1440px]:inline-flex"
              resolveValue={async () => formatImapExportLine(item)}
              label="复制 IMAP 格式"
              text="IMAP"
            />
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="mail-action-wide h-[26px] px-2 text-[11.5px]"
            onClick={() => onSelectVault(item)}
          >
            转自用
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-9 sm:size-[26px]"
                aria-label={`更多操作 · ${item.address}`}
              >
                <MoreHorizontal
                  className="size-3.5"
                  strokeWidth={1.7}
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onClick={() => onCopyMenuLink(item, 'otp')}>
                <Copy className="size-3.5" strokeWidth={1.7} />
                复制取码
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onCopyMenuLink(item, 'view')}>
                <Link2 className="size-3.5" strokeWidth={1.7} />
                复制查看链接
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onSelectVault(item)}>
                <Star className="size-3.5" strokeWidth={1.7} />
                移入自用收藏
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {imapReady ? (
                <DropdownMenuItem
                  onClick={() =>
                    onCopy(
                      formatImapExportLine(item),
                      '已复制 IMAP 格式'
                    )
                  }
                >
                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                  复制 IMAP 格式
                </DropdownMenuItem>
              ) : null}
              {legacyReady ? (
                <DropdownMenuItem
                  onClick={() =>
                    onCopy(
                      formatLegacyDirectLink(item),
                      '已复制旧直达链接'
                    )
                  }
                >
                  <Link2 className="size-3.5" strokeWidth={1.7} />
                  复制旧直达链接
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={() => onSelectLabel(item)}>
                <Pencil className="size-3.5" strokeWidth={1.7} />
                编辑邮箱标签
              </DropdownMenuItem>
              <DropdownMenuCheckboxItem
                checked={item.enabled}
                onCheckedChange={() => onToggleEnabled(item)}
              >
                启用邮箱
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => onRotate(item, 'key')}
              >
                <KeyRound className="size-3.5" strokeWidth={1.7} />
                轮换 API Key
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => onRotate(item, 'credentials')}
              >
                轮换整套凭证
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() => onSelectDelete(item)}
              >
                <Trash2 className="size-3.5" strokeWidth={1.7} />
                永久删除
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </TableCell>
    </TableRow>
  );
});
