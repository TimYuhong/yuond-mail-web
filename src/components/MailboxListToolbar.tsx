import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { StatValue } from './StatValue';
import './mailbox-list-toolbar.css';

type Props = {
  title: string;
  count: number;
  unread: number;
  unreadOnly: boolean;
  onUnreadChange: (value: boolean) => void;
  controls: string;
  headingAction?: ReactNode;
  onShowAll?: () => void;
  children: ReactNode;
};

export function MailboxListToolbar({
  title, count, unread, unreadOnly, onUnreadChange, controls, headingAction, onShowAll, children,
}: Props) {
  return (
    <div className="mailbox-tools">
      <div className="mailbox-tools-heading">
        <h2 className="truncate text-sm font-semibold" title={title}>{title}</h2>
        <span className="op-count-badge shrink-0">{count} 个邮箱</span>
        {headingAction}
        {onShowAll && (
          <Button type="button" variant="ghost" size="xs" className="text-[var(--op-accent)]"
            onClick={onShowAll}>查看全部</Button>
        )}
      </div>
      <div className="mailbox-tools-actions">
        <Button type="button" size="xs" variant="outline" className="console-tool-button mailbox-unread"
          aria-pressed={unreadOnly} aria-controls={controls} onClick={() => onUnreadChange(!unreadOnly)}>
          <span aria-hidden="true" className="op-status-dot" />
          只看未读
          <StatValue value={unread} />
        </Button>
        {children}
      </div>
    </div>
  );
}
