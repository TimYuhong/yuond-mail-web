import { memo } from 'react';
import { CalendarDays, Mail } from 'lucide-react';
import { YuondMark } from './YuondMark';
import { AccountMark } from './AccountMark';

// Presentation only. Never send private sender names or addresses to an icon service.
export const SenderMark = memo(function SenderMark({ sender }: { sender?: string }) {
  const name = sender?.trim() || '';
  const key = name.toLowerCase();
  let mark;
  switch (key) {
    case 'yuond':
    case 'yuond mail':
      mark = <YuondMark size={23} className="text-[#eb662e]" />;
      break;
    case 'google calendar':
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
    case '':
      mark = <Mail size={17} />;
      break;
    default:
      return <span className="sender-mark" aria-hidden="true"><AccountMark name={name} custom size="sm" /></span>;
  }
  return <span className="sender-mark" aria-hidden="true">{mark}</span>;
});
