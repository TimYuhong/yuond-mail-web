import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { Check, Copy } from 'lucide';
import { ArrowLeft, Paperclip, Trash2 } from 'lucide-react';
import { formatBytes, formatShortTime } from '../lib/format';
import { parseSender } from '../lib/mailSender';
import type { MailDetail } from '../lib/types';
import { MailCode } from './MailCode';
import { SenderMark } from './SenderMark';
import { Skeleton } from '@/components/ui/skeleton';
import { InlineCopyButton } from './InlineCopyButton';
import { Button } from '@/components/ui/button';
import JellyRadio from '@/components/JellyRadio';
import MorphIcon from '@/components/MorphIcon';
import './inbox-reader.css';

type InboxReaderProps = {
  address: string;
  detail: MailDetail;
  html: string;
  htmlPending: boolean;
  viewMode: 'html' | 'text';
  onViewMode: (mode: 'html' | 'text') => void;
  onDelete: () => void;
  canDelete: boolean;
} & ({
  embedded: true;
  loading: boolean;
} | {
  embedded?: false;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => Promise<void>;
  onBack: () => void;
  previewOnly: boolean;
  onMarkRead: () => void;
});

export function InboxReader(props: InboxReaderProps) {
  const { address, detail, html, htmlPending, viewMode, onViewMode, onDelete, canDelete } = props;
  const panel = useId();
  const loading = props.embedded && props.loading;
  const copyKey = `detail:${address}:${detail.id}`;
  const copied = !props.embedded && props.copiedKey === copyKey;
  const otp = props.embedded ? detail.otp?.trim() : detail.otp;
  const htmlAvailable = useMemo(() => detail.has_html && Boolean(html.trim()), [detail.has_html, html]);
  // Defer potentially large alternate text. Keep its scroll position once opened.
  const [textVisited, setTextVisited] = useState(false);
  const showingHtml = viewMode === 'html' && htmlAvailable;
  const loadingHtml = detail.has_html && htmlPending && !htmlAvailable && viewMode === 'html';
  const sender = parseSender(detail.from ?? '');
  const senderName = sender.name;
  const senderAddress = sender.email || sender.full || '未知发件人';
  const attachments = detail.attachments ?? [];
  const bodyRef = useRef<HTMLDivElement>(null);
  const modeMotion = useRef<Animation | undefined>(undefined);
  const reducedMotion = usePrefersReducedMotion();
  useLayoutEffect(() => () => modeMotion.current?.cancel(), [reducedMotion]);

  function switchMode(value: string | number) {
    const mode = value === 'text' ? 'text' : 'html';
    if (mode === viewMode) return;
    if (mode === 'text') setTextVisited(true);
    onViewMode(mode);
    modeMotion.current?.cancel();
    if (reducedMotion) return;
    modeMotion.current = bodyRef.current?.animate?.(
      [{ transform: `translateX(${mode === 'text' ? 6 : -6}px)`, opacity: 0.72 },
       { transform: 'translateX(0)', opacity: 1 }],
      { duration: 130, easing: 'ease-out' },
    );
  }

  return (
    <div className="inbox-reader-content">
      <header className="inbox-reader-header">
        {!props.embedded && (
          <Button type="button" size="xs" variant="link" className="inbox-drawer-back" onClick={props.onBack}>
            <ArrowLeft size={15} aria-hidden="true" />返回列表
          </Button>
        )}
        <h3 dir="auto">{detail.subject || '（无主题）'}</h3>
        <div className="inbox-reader-meta">
          {props.embedded && <SenderMark sender={senderName || senderAddress} />}
          <div className="inbox-reader-sender">
            {senderName && senderName !== senderAddress && (
              <strong><bdi>{senderName}</bdi></strong>
            )}
            <span className="inbox-reader-sender-address">
              <bdi dir="ltr">{senderAddress}</bdi>
              {/^[^\s@]+@[^\s@]+$/.test(sender.email) && <InlineCopyButton variant="ghost" label="复制发件人地址" value={sender.email} />}
            </span>
          </div>
          <div className="inbox-reader-stamp">
            <time dateTime={detail.received_at} title={detail.received_at}>
              {formatShortTime(detail.received_at)}
            </time>
            {!props.embedded && props.previewOnly && (
              <div className="inbox-reader-preview">
                预览中
                <Button type="button" size="xs" variant="outline" onClick={props.onMarkRead}>标为已读</Button>
              </div>
            )}
          </div>
        </div>
        {otp && (props.embedded ? (
          <MailCode code={otp} messageId={detail.id} />
        ) : (
          <button
            type="button"
            className="inbox-reader-code"
            aria-label={`复制验证码 ${otp}`}
            onClick={() => void props.onCopy(copyKey, otp)}
          >
            验证码
            <bdi>{otp}</bdi>
            <span role="status">
              {copied ? '已复制' : '复制'}
              <span aria-hidden="true">
                <MorphIcon icon={copied ? Check : Copy} size={14} className="size-3.5" />
              </span>
            </span>
          </button>
        ))}
        {attachments.length > 0 && (
          <details className="inbox-reader-files" open={attachments.length <= 2}>
            <summary>
              <Paperclip size={13} aria-hidden="true" />
              {attachments.length} 个附件
            </summary>
            <ul>
              {attachments.map((file, index) => (
                <li key={index}>
                  <bdi>{file.filename || '未命名附件'}</bdi>
                  <span>{formatBytes(file.size)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </header>
      <div className="inbox-reader-body" ref={bodyRef}>
        <div id={panel + "-html"} hidden={!showingHtml}>
          {htmlAvailable && (
            <iframe
              title="邮件网页正文"
              srcDoc={html}
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
            />
          )}
        </div>
        <div id={panel + "-text"} hidden={showingHtml} tabIndex={0} aria-label="纯文本正文" role="region">
          {loading ? (
            <div className="history-reader-loading grid gap-3 py-5" role="status" aria-label="正在读取邮件">
              <Skeleton className="h-3 w-1/4" />
              <Skeleton className="h-3 w-5/6" />
              <Skeleton className="h-3 w-2/3" />
            </div>
          ) : (!showingHtml || textVisited) && (
            <pre>{detail.text?.trim() ? detail.text : loadingHtml ? '正在加载网页…' :
              detail.has_html && !htmlAvailable ? '此邮件未提供可显示的网页内容，也没有纯文本正文。' :
              htmlAvailable ? '(无纯文本正文)' : '此邮件没有可显示的正文。'}</pre>
          )}
        </div>
      </div>
      <footer className="inbox-reader-actions">
        {htmlAvailable ? (
          <JellyRadio
            compact
            ariaLabel="邮件视图模式"
            value={viewMode}
            onChange={switchMode}
            items={[
              { value: 'html', label: '网页', ariaControls: panel + '-html' },
              { value: 'text', label: '纯文本', ariaControls: panel + '-text' },
            ]}
          />
        ) : (
          <span>{loading ? null : loadingHtml && !detail.text ? '网页加载中' : '纯文本'}</span>
        )}
        <Button type="button" size="xs" variant="ghost" disabled={!canDelete} onClick={onDelete}>
          <Trash2 size={14} strokeWidth={1.7} aria-hidden="true" />删除邮件
        </Button>
      </footer>
    </div>
  );
}
