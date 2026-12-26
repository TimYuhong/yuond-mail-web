import { memo, useCallback } from 'react';
import { Check, Copy } from 'lucide';
import { Trash2 } from 'lucide-react';
import MorphIcon from '@/components/MorphIcon';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatShortTime } from '../lib/format';
import type { MailListItem } from '../lib/types';

type RowProps = Pick<MailListItem, 'id' | 'from' | 'received_at' | 'subject' | 'unread' | 'otp'> & {
  active: boolean;
  copied: boolean;
  copyKey: string;
  onSelect: (id: number) => void;
  onDelete: (target: Pick<MailListItem, 'id' | 'subject'>) => void;
  onHoverStart: (id: number) => void;
  onHoverEnd: () => void;
  onCopy: (key: string, text: string) => Promise<void>;
  onOtpRef: (id: number, el: HTMLButtonElement | null) => void;
};

export const InboxMessageRow = memo(function InboxMessageRow({
  id, from, received_at, subject, unread, otp, active, copied, copyKey,
  onSelect, onDelete, onHoverStart, onHoverEnd, onCopy, onOtpRef,
}: RowProps) {
  const registerOtp = useCallback(
    (el: HTMLButtonElement | null) => onOtpRef(id, el),
    [id, onOtpRef]
  );

  return (
    <div
      data-otp={otp ? 'true' : 'false'}
      data-active={active ? 'true' : 'false'}
      data-unread={unread ? 'true' : 'false'}
      onMouseEnter={() => onHoverStart(id)}
      onMouseLeave={onHoverEnd}
      className="inbox-mail-card"
    >
      <div className="inbox-drawer-thread-row">
        <Button
          type="button"
          variant="ghost"
          onClick={() => onSelect(id)}
          onFocus={() => onHoverStart(id)}
          onBlur={onHoverEnd}
          className="inbox-drawer-thread-hit after:absolute after:inset-0 after:z-0 after:rounded-[11px] after:content-[''] hover:bg-transparent dark:hover:bg-transparent focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-[var(--ds-border-focus)]"
        >
          <span className="inbox-drawer-thread-sender">
            {unread ? (
              <span className="inbox-drawer-unread-dot" aria-hidden="true" />
            ) : null}
            <span className="inbox-drawer-thread-from">{from}</span>
            <span className="inbox-drawer-thread-time">
              {formatShortTime(received_at)}
            </span>
          </span>
          <span className="inbox-drawer-thread-subject">{subject}</span>
        </Button>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => onDelete({ id, subject })}
              aria-label="删除邮件"
              className="relative z-10 inbox-drawer-thread-delete"
            >
              <Trash2 className="size-3.5" strokeWidth={1.7} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>删除邮件</TooltipContent>
        </Tooltip>
      </div>

      {otp ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          ref={registerOtp}
          data-otp-action="true"
          className="inbox-drawer-otp-badge tabular-nums"
          onClick={() => void onCopy(copyKey, otp)}
        >
          验证码 {otp}
          <span
            className={`inbox-drawer-copy-icon is-small${copied ? ' is-done' : ''}`}
            aria-hidden="true"
          >
            <MorphIcon
              icon={copied ? Check : Copy}
              size={12}
              className="size-3"
            />
          </span>
        </Button>
      ) : null}
    </div>
  );
});
