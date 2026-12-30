import { useLayoutEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Copy } from 'lucide';
import MorphIcon from '@/components/MorphIcon';
import { copyText } from '@/lib/format';
import './latest-mail-preview.css';

export function MailCode({ code, messageId }: { code: string; messageId: number }) {
  const [feedback, setFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copySequence = useRef(0);
  const reset = useRef<number | undefined>(undefined);
  const icon = feedback === 'copied' ? Check : feedback === 'failed' ? CircleAlert : Copy;
  const action = feedback === 'copied' ? '已复制' : feedback === 'failed' ? '重试' : '复制';

  useLayoutEffect(() => {
    setFeedback('idle');
    return () => {
      ++copySequence.current;
      window.clearTimeout(reset.current);
    };
  }, [messageId, code]);

  const copy = async () => {
    const attempt = ++copySequence.current;
    const ok = await copyText(code);
    if (copySequence.current !== attempt) return;
    window.clearTimeout(reset.current);
    setFeedback(ok ? 'copied' : 'failed');
    reset.current = window.setTimeout(() => setFeedback('idle'), 1800);
  };

  return (
    <>
      <button
        type="button"
        className="latest-mail-otp"
        onClick={copy}
        data-copy-state={feedback}
        title={feedback === 'failed' ? '复制失败，请重试' : undefined}
        aria-label={`复制验证码 ${code}`}
      >
        <span className="latest-mail-otp-label">验证码</span>
        <code>{code}</code>
        <span className="latest-mail-otp-action" aria-hidden="true">
          {action}
          <MorphIcon icon={icon} size={14} className="size-3.5" />
        </span>
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {feedback === 'copied' ? '验证码已复制' : feedback === 'failed' ? '验证码复制失败' : ''}
      </span>
    </>
  );
}
