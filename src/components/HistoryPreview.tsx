import { useCallback, useLayoutEffect, useState } from 'react';
import { motion, useIsPresent } from 'motion/react';
import { useAuthCore } from '@/context/AuthContext';
import type { InboxItem } from '@/lib/inboxHistory';
import { mailCache } from '@/lib/mailCache';
import { checkDetailTarget, fetchPreviewContent } from '@/lib/mailPreview';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { MailPreviewPanel, previewExit } from './LatestMailPreview';
import { EmailAddressCell } from './MailboxActions';
import { usePreviewScroll } from './useMailPreviewRows';
import './latest-mail-preview.css';

interface HistoryPreviewProps {
  item: InboxItem;
  onOpen: () => void;
  onClose: () => void;
  inboxOpen: boolean;
}

interface Preview {
  id: number;
  otp: string;
  excerpt: string;
}

export function HistoryPreview({ item, onOpen, onClose, inboxOpen }: HistoryPreviewProps) {
  const { id, alias_id: aliasId, address } = item;
  const { authenticated, sessionGen, hideDetails, copyWithFeedback } = useAuthCore();
  const reducedMotion = usePrefersReducedMotion();
  const present = useIsPresent();
  const active = present && authenticated && !hideDetails;
  const panelId = `history-preview-${aliasId}-${id}`;
  const triggerId = `history-preview-trigger-${aliasId}-${id}`;
  const [mail, setMail] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  usePreviewScroll(active ? panelId : null);

  useLayoutEffect(() => {
    // Rejoin the cache on drawer close. Deleting a message there invalidates its entry.
    if (inboxOpen) return;
    setError(null);
    if (!active) {
      setMail(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const showPreview = async () => {
      // A cached preview is ready before paint, with no loading flash after reading.
      const cached = mailCache.get(address, id);
      if (!cached) setMail(null);
      const { detail } = cached ?? (await mailCache.load(
        address, id, shared => fetchPreviewContent(address, id, shared, aliasId), { signal }
      )).content;
      if (signal.aborted) return;
      // Other consumers (including the drawer) can populate the shared cache.
      checkDetailTarget(detail, address, id, aliasId);
      const text = detail.text?.slice(0, 480).replace(/\s+/g, ' ').trim();
      setMail({
        id, otp: detail.otp,
        excerpt: text || (detail.has_html ? '打开邮件查看网页正文' : '这封邮件没有可预览的正文'),
      });
    };
    void showPreview().catch(err => {
      if (signal.aborted) return;
      setMail(null);
      setError(err instanceof Error && err.message ? err.message : '读取邮件失败');
    });
    return () => controller.abort();
  }, [active, address, aliasId, id, sessionGen, attempt, inboxOpen]);

  const dismiss = useCallback(() => {
    document.getElementById(triggerId)?.focus({ preventScroll: true });
    onClose();
  }, [triggerId, onClose]);

  return (
    <motion.div
      id={panelId}
      className="history-preview latest-preview-motion min-w-0 basis-full overflow-hidden"
      role="region"
      aria-label="邮件预览"
      inert={!active}
      aria-hidden={!active || undefined}
      initial={reducedMotion ? false : { height: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={reducedMotion ? { duration: 0 } : previewExit}
    >
      {!active ? (
        <div className="latest-mail-preview" aria-hidden="true"><div className="latest-mail-status" /></div>
      ) : (
        <MailPreviewPanel
          mail={mail}
          loading={!mail && !error}
          error={error}
          triggerId={triggerId}
          inboxOpen={inboxOpen}
          onOpen={onOpen}
          onClose={dismiss}
          onRefresh={() => {
            // A mismatched cached recipient must not trap retries on the same entry.
            if (mailCache.has(address, id)) mailCache.invalidateMessage(address, id);
            setAttempt(n => n + 1);
          }}
          loadingText="正在读取邮件…"
          closeLabel="收起邮件预览"
        >
          {mail && (
            <>
              <div className="latest-mail-byline">
                <span className="sr-only">收件人</span>
                <EmailAddressCell address={address} onCopy={value => void copyWithFeedback(value, '收件地址已复制')} />
              </div>
              <span className="latest-mail-subject" dir="auto">{mail.excerpt}</span>
            </>
          )}
        </MailPreviewPanel>
      )}
    </motion.div>
  );
}
