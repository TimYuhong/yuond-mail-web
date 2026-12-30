import { memo } from 'react';
import { CalendarDays, Mail } from 'lucide-react';
import { senderBrand, senderIconDomain, type SenderBrand } from '../lib/senderBrand';
import { SenderIcon } from './SenderIcon';
import { YuondMark } from './YuondMark';
import senderMarks from '../assets/sender-brands.svg?no-inline';
import { AccountMark } from './AccountMark';

const openAI = (
  <svg width="23" height="23" viewBox="-130 -130 260 260" className="text-[var(--op-text-1)]"
    fill="none" stroke="currentColor" strokeWidth="15" strokeLinecap="round" strokeLinejoin="round">
    {[0, 60, 120, 180, 240, 300].map(angle => (
      <path key={angle} transform={`rotate(${angle})`} d="M-38 -22 38 -66 93 -34A56 56 0 0 1 76 69" />
    ))}
  </svg>
);

export const SenderMark = memo(function SenderMark({ sender, email, brand, domain }: {
  sender?: string; email?: string; brand?: SenderBrand; domain?: string;
}) {
  const name = sender?.trim() || '';
  const key = brand ?? senderBrand(name, email);
  let mark;
  switch (key) {
    case 'openai':
      mark = openAI;
      break;
    case 'opencode':
    case 'github':
    case 'cloudflare':
    case 'claude':
    case 'anthropic':
    case 'meta':
    case 'facebook':
    case 'instagram':
    case 'google':
    case 'microsoft':
    case 'apple':
    case 'telegram':
      mark = (
        <svg width="23" height="23" className="text-[var(--op-text-1)]">
          <use href={`${senderMarks}#${key}`} />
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
    case 'notion':
      mark = <b className="font-serif text-xl text-[var(--op-text-1)]">N</b>;
      break;
    default: {
      mark = name ? <AccountMark name={name} custom size="sm" /> : <Mail size={17} />;
      const host = domain ?? senderIconDomain(email);
      if (name && host) mark = <SenderIcon key={host} domain={host}>{mark}</SenderIcon>;
    }
  }
  return <span className="sender-mark" aria-hidden="true">{mark}</span>;
});
