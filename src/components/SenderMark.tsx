import { memo } from 'react';
import { CalendarDays, Mail } from 'lucide-react';
import { senderBrand, type SenderBrand } from '../lib/senderBrand';
import { YuondMark } from './YuondMark';
import { AccountMark } from './AccountMark';

const openAI = (
  <svg width="23" height="23" viewBox="-130 -130 260 260" className="text-[var(--op-text-1)]"
    fill="none" stroke="currentColor" strokeWidth="15" strokeLinecap="round" strokeLinejoin="round">
    {[0, 60, 120, 180, 240, 300].map(angle => (
      <path key={angle} transform={`rotate(${angle})`} d="M-38 -22 38 -66 93 -34A56 56 0 0 1 76 69" />
    ))}
  </svg>
);

const claude = (
  <svg width="23" height="23" viewBox="0 0 24 24" fill="#d97757">
    <path d="M10.6 2.2 12.2 1l.6 8.5 3.8-8.6 1.6.6-3.5 8.8 6.1-5.7 1.1 1.8-6.3 5 7.1-.8.6 1.7-8.4 1.2 6.7 3-1 1.8-6.2-3.4 4.1 6.4-1.7.9-3.9-7-.1 7.4-2.2.5.4-8.3-3.7 7-1.7-1 4.5-7-7.2 4.8L1.5 17l7.8-4.3-8.5.5.3-2.2 8.3.4L2 8l1.2-1.8 6.8 4.3-4.1-7.1 2-.7 3.3 7.1Z" />
  </svg>
);

export const SenderMark = memo(function SenderMark({ sender, email, brand }: {
  sender?: string; email?: string; brand?: SenderBrand;
}) {
  const name = sender?.trim() || '';
  const key = brand ?? senderBrand(name, email);
  let mark;
  switch (key) {
    case 'openai':
      mark = openAI;
      break;
    case 'claude':
      mark = claude;
      break;
    case 'anthropic':
      mark = (
        <svg width="23" height="23" viewBox="0 0 24 24" fill="currentColor" className="text-[var(--op-text-1)]">
          <path fillRule="evenodd" d="M0 20 6.5 4h4.4l6.5 16h-4.1l-1.4-3.6H5.5L4.1 20ZM6.8 13h3.8L8.7 8ZM13.1 4h4.2L24 20h-4.2Z" />
        </svg>
      );
      break;
    case 'meta':
      mark = (
        <svg width="25" height="19" viewBox="0 0 28 20" fill="none" stroke="#1683f7" strokeWidth="3.2">
          <path d="M14 8C11.7 4.7 10 2.6 7.6 2.6 4 2.6 1.8 9.5 1.8 13.3c0 2.6 1.2 4.1 3.4 4.1 3 0 4.9-3.5 8.8-9.4 2.8-4.3 4.4-5.4 6.5-5.4 3.4 0 5.7 6.7 5.7 10.7 0 2.6-1.1 4.1-3.3 4.1-3.1 0-5-3.1-8.9-9.4Z" />
        </svg>
      );
      break;
    case 'facebook':
      mark = (
        <svg width="22" height="22" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="12" fill="#1877f2" />
          <path fill="white" d="M10 23.8V15H7v-3.6h3V9c0-3.3 1.7-5 5-5l2.7.2v3.2H16q-2.1 0-2.1 2.1v1.9h3.7L17 15h-3.1v8.8q-2 .4-3.9 0" />
        </svg>
      );
      break;
    case 'instagram':
      mark = (
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#e43d77" strokeWidth="2.2">
          <rect x="2" y="2" width="20" height="20" rx="6" />
          <circle cx="12" cy="12" r="4.8" />
          <circle cx="18" cy="6" r="1.4" fill="#e43d77" stroke="none" />
        </svg>
      );
      break;
    case 'google':
      mark = (
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none" strokeWidth="4.5">
          <path stroke="#ea4335" d="M3.5 7.7A9.5 9.5 0 0 1 18.5 5" />
          <path stroke="#fbbc05" d="M3.6 16.5a9.5 9.5 0 0 1 0-9" />
          <path stroke="#34a853" d="M3.5 16.3a9.5 9.5 0 0 0 15 2.6" />
          <path stroke="#4285f4" d="M18.3 19.1Q21.4 16.5 21 12H12" />
        </svg>
      );
      break;
    case 'microsoft':
      mark = (
        <svg width="19" height="19" viewBox="0 0 19 19">
          <path fill="#f25022" d="M0 0h9v9H0z" />
          <path fill="#7fba00" d="M10 0h9v9h-9z" />
          <path fill="#00a4ef" d="M0 10h9v9H0z" />
          <path fill="#ffb900" d="M10 10h9v9h-9z" />
        </svg>
      );
      break;
    case 'apple':
      mark = (
        <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" className="text-[var(--op-text-1)]">
          <path d="M12 6C12 3.5 14.3 1 16.7.7 17 3.1 14.5 6 12 6ZM20.5 8.4a5 5 0 0 0 .7 9c-1 2.7-3.2 5.8-4.8 5.8-1.5 0-2.4-1-4.2-1s-2.9 1-4.2 1C5.3 23.2 2 16.8 2.7 12c.5-3.3 2.9-5.6 6-5.6 1.6 0 2.7 1 3.8 1 1 0 2.7-1.1 4.4-1.1 1.6 0 2.8.7 3.6 2.1Z" />
        </svg>
      );
      break;
    case 'telegram':
      mark = (
        <svg width="23" height="23" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="12" fill="#229ed9" />
          <path fill="white" d="M5 11.5 17.7 6q1.2-.5 1 .9l-2 10.6q-.3 1.4-1.6.6l-4.7-3.4q-.6-.5.1-1.2l5-4.7q.3-.6-.4-.2l-6.4 4.1q-.7.5-1.4.3L5 12.4q-1.2-.4 0-.9" />
        </svg>
      );
      break;
    case 'yuond':
      mark = <YuondMark size={23} className="text-[#eb662e]" />;
      break;
    case 'calendar':
      mark = <CalendarDays size={21} className="text-[var(--mail-info)]" />;
      break;
    case 'figma':
      mark = (
        <svg viewBox="0 0 20 30" width="16" height="24">
          <path fill="#f24e1e" d="M5 0h5v10H5A5 5 0 0 1 5 0" />
          <path fill="#ff7262" d="M10 0h5a5 5 0 0 1 0 10h-5z" />
          <path fill="#a259ff" d="M5 10h5v10H5a5 5 0 0 1 0-10" />
          <circle cx="15" cy="15" r="5" fill="#1abcfe" />
          <path fill="#0acf83" d="M5 20h5v5a5 5 0 1 1-5-5" />
        </svg>
      );
      break;
    case 'github':
      mark = (
        <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" className="text-[var(--op-text-1)]">
          <path fillRule="evenodd" d="M12 0A12 12 0 0 0 8 23.3v-3c-3.5.7-3.8-1.4-4.7-2.5-.6-.7.2-1 1.1-.5 1.2.7 1.2 2.2 3.8 1.5.1-.7.4-1.2.8-1.5-5.2-.6-7-6.1-4-9.4-.3-.9-.3-2 .1-3.2 1.2-.1 2.4.5 3.6 1.3a13 13 0 0 1 6.6 0c1.2-.8 2.4-1.4 3.6-1.3.4 1.2.4 2.3.1 3.2 3 3.3 1.2 8.8-4 9.4.6.6 1 1.1 1 2.5v3.5A12 12 0 0 0 12 0" />
        </svg>
      );
      break;
    case 'cloudflare':
      mark = (
        <svg width="26" height="20" viewBox="0 0 32 20" fill="#f58220">
          <path d="M1 17h21l2-5a9 9 0 0 0-17-3 5 5 0 0 0-5 5z" />
          <path fill="#fbb53e" d="M23 17h8a7 7 0 0 0-6-8z" />
          <path d="M9 14h12" stroke="white" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
      break;
    case 'notion':
      mark = <b className="font-serif text-xl text-[var(--op-text-1)]">N</b>;
      break;
    default:
      mark = name ? <AccountMark name={name} custom size="sm" /> : <Mail size={17} />;
  }
  return <span className="sender-mark" aria-hidden="true">{mark}</span>;
});
