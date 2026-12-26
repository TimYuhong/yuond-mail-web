import { memo, useCallback, useState } from 'react';
import { motion } from 'motion/react';
import { Check, Copy } from 'lucide';
import { Trash2 } from 'lucide-react';
import MorphIcon from '@/components/MorphIcon';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { formatShortTime } from '../lib/format';
import type { MailListItem } from '../lib/types';
import './inbox-message-row.css';

type RowProps = Pick<MailListItem, 'id' | 'from' | 'received_at' | 'subject' | 'unread' | 'otp'> & {
  latest: boolean;
  arriving?: boolean;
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

function parseSender(raw: string) {
  const value = (raw || '').trim();
  if (!value) return { name: '未知发件人', full: '未知发件人', email: '' };
  if (value.endsWith('>')) {
    const lt = value.lastIndexOf('<');
    if (lt > -1) {
      const email = value.slice(lt + 1, -1).trim();
      const name = value.slice(0, lt).trim().replace(/^"(.*)"$/, '$1').trim();
      if (name) return { name, full: value, email };
      if (email) return { name: email, full: email, email: '' };
    }
  }
  return { name: value, full: value, email: '' };
}

const ACTIVE_SPRING = { type: 'spring' as const, stiffness: 540, damping: 44, mass: 0.7 };

export const InboxMessageRow = memo(function InboxMessageRow({
  id, from, received_at, subject, unread, otp, latest, arriving = false, active, copied, copyKey,
  onSelect, onDelete, onHoverStart, onHoverEnd, onCopy, onOtpRef,
}: RowProps) {
  const registerOtp = useCallback(
    (el: HTMLButtonElement | null) => onOtpRef(id, el),
    [id, onOtpRef]
  );

  const sender = parseSender(from);
  const subjectText = subject?.trim() || '（无主题）';
  const reducedMotion = usePrefersReducedMotion();
  const animateArrival = arriving && !reducedMotion;
  const [clipArrival, setClipArrival] = useState(() => arriving && !reducedMotion);

  return (
    <motion.div
      data-otp={otp ? 'true' : 'false'}
      data-active={active ? 'true' : 'false'}
      data-unread={unread ? 'true' : 'false'}
      data-arriving={arriving ? 'true' : 'false'}
      onMouseEnter={() => onHoverStart(id)}
      onMouseLeave={onHoverEnd}
      className="inbox-mail-card inbox-message-row"
      style={clipArrival && animateArrival ? { overflow: 'hidden' } : undefined}
      initial={animateArrival ? {
        height: 0,
        opacity: 0,
        paddingTop: 0,
        paddingBottom: 0,
        borderTopWidth: 0,
        borderBottomWidth: 0,
      } : false}
      animate={animateArrival ? {
        height: 'auto',
        opacity: 1,
        paddingTop: 10,
        paddingBottom: 11,
        borderTopWidth: 1,
        borderBottomWidth: 1,
      } : undefined}
      transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
      onAnimationComplete={() => {
        if (clipArrival) setClipArrival(false);
      }}
    >
      {active ? (
        <motion.span
          aria-hidden="true"
          layoutId="inbox-message-active-bg"
          className="inbox-message-active-bg"
          transition={reducedMotion ? { duration: 0 } : ACTIVE_SPRING}
        />
      ) : null}

      <div className="inbox-drawer-thread-row">
        <Button
          type="button"
          variant="ghost"
          onClick={() => onSelect(id)}
          onFocus={() => onHoverStart(id)}
          onBlur={onHoverEnd}
          aria-current={active ? 'true' : undefined}
          className="inbox-drawer-thread-hit"
        >
          <span className="inbox-drawer-thread-sender">
            {unread ? <span className="sr-only">未读，</span> : null}
            {unread ? (
              <span className="inbox-drawer-unread-dot" aria-hidden="true" />
            ) : null}
            <span className="inbox-drawer-thread-from" title={sender.full}>
              {sender.name}
            </span>
            {sender.email ? (
              <span className="sr-only">{` ${sender.email}`}</span>
            ) : null}
            <span className="inbox-drawer-thread-time">
              {formatShortTime(received_at)}
            </span>
          </span>
          <span className="inbox-drawer-thread-subject">{subjectText}</span>
        </Button>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => onDelete({ id, subject })}
              aria-label={`删除邮件：${sender.name}，${subjectText}`}
              className="inbox-drawer-thread-delete"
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
          data-otp-latest={latest ? 'true' : 'false'}
          data-copied={copied ? 'true' : 'false'}
          className={`inbox-drawer-otp-badge${latest ? ' is-latest' : ' is-history'}`}
          aria-label={`复制${latest ? '最新' : ''}验证码 ${otp}`}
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
    </motion.div>
  );
});
