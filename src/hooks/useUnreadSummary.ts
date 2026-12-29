import { useMemo } from 'react';
import { useUnreadMap } from '../context/AuthContext';

export function useUnreadSummary() {
  const unreadMap = useUnreadMap();
  return useMemo(() => {
    let mails = 0;
    let mailboxes = 0;
    for (const entry of Object.values(unreadMap)) {
      const count =
        typeof entry?.unread === 'number' && Number.isFinite(entry.unread)
          ? Math.max(0, entry.unread)
          : 0;
      if (count > 0) {
        mails += count;
        mailboxes += 1;
      }
    }
    return { mails, mailboxes };
  }, [unreadMap]);
}
