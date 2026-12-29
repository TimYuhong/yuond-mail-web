import { Check, Copy } from 'lucide';
import { CheckCheck, Eraser, Mail, RefreshCw, X } from 'lucide-react';
import MorphIcon from '@/components/MorphIcon';
import { Button } from '@/components/ui/button';
import { SheetClose, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { StatusPill } from './MailBadges';
import './inbox-toolbar.css';

type InboxToolbarProps = {
  address: string;
  isVaulted: boolean;
  copied: boolean;
  onCopy: () => void;
  onMarkAllRead: () => void;
  onRefresh: () => void;
  onClear: () => void;
  canClear: boolean;
  loading: boolean;
};

export function InboxToolbar({
  address,
  isVaulted,
  copied,
  onCopy,
  onMarkAllRead,
  onRefresh,
  onClear,
  canClear,
  loading,
}: InboxToolbarProps) {
  return (
    <SheetHeader className="inbox-toolbar">
      <div className="inbox-toolbar-identity">
        <span className="inbox-toolbar-tray" aria-hidden="true">
          <Mail className="inbox-toolbar-icon" strokeWidth={1.75} />
        </span>
        <SheetTitle className="inbox-toolbar-address" title={`${address} · J 下一封 / K 上一封`}>
          {address}
        </SheetTitle>
        {isVaulted ? (
          <StatusPill tone="gold" bordered>
            自用
          </StatusPill>
        ) : null}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={`inbox-toolbar-copy${copied ? ' is-done' : ''}`}
              onClick={onCopy}
              aria-label={copied ? '邮箱地址已复制' : '复制邮箱地址'}
            >
              <span
                className={`inbox-drawer-copy-icon${copied ? ' is-done' : ''}`}
                aria-hidden="true"
              >
                <MorphIcon
                  icon={copied ? Check : Copy}
                  size={14}
                  className="size-3.5"
                />
              </span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>{copied ? '已复制' : '复制邮箱地址'}</TooltipContent>
        </Tooltip>
      </div>

      <div className="inbox-toolbar-actions" role="group" aria-label="邮件操作">
        <div className="inbox-toolbar-group">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="inbox-toolbar-btn"
                onClick={onMarkAllRead}
                aria-label="全部已读"
              >
                <CheckCheck
                  className="inbox-toolbar-icon"
                  strokeWidth={1.7}
                  aria-hidden="true"
                />
                <span className="inbox-toolbar-label">全部已读</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>全部已读</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`inbox-toolbar-btn${loading ? ' is-loading' : ''}`}
                onClick={onRefresh}
                aria-label="刷新"
                aria-busy={loading}
              >
                <RefreshCw
                  className="inbox-toolbar-icon"
                  strokeWidth={1.7}
                  aria-hidden="true"
                />
                <span className="inbox-toolbar-label">刷新</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>刷新</TooltipContent>
          </Tooltip>
        </div>

        <div className="inbox-toolbar-group inbox-toolbar-group-end">
          <span className="inbox-toolbar-divider" aria-hidden="true" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="inbox-toolbar-iconbtn inbox-toolbar-danger"
                onClick={onClear}
                disabled={!canClear}
                aria-label="清空邮件"
              >
                <Eraser
                  className="inbox-toolbar-icon"
                  strokeWidth={1.7}
                  aria-hidden="true"
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent>清空邮件</TooltipContent>
          </Tooltip>

          <span className="inbox-toolbar-divider" aria-hidden="true" />

          <Tooltip>
            <TooltipTrigger asChild>
              <SheetClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="inbox-toolbar-iconbtn inbox-toolbar-close"
                  aria-label="关闭"
                >
                  <X
                    className="inbox-toolbar-icon"
                    strokeWidth={1.7}
                    aria-hidden="true"
                  />
                </Button>
              </SheetClose>
            </TooltipTrigger>
            <TooltipContent>关闭</TooltipContent>
          </Tooltip>
        </div>
      </div>
    </SheetHeader>
  );
}
