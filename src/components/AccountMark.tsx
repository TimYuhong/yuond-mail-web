import { memo, useId } from 'react';
import './account-mark.css';

interface AccountMarkProps {
  name: string;
  custom: boolean;
  size?: 'sm' | 'md';
}

const tones = ['apricot', 'lagoon', 'jade', 'honey', 'iris', 'leaf', 'rose'] as const;

function domainTone(domain: string) {
  let hash = 0;
  for (let i = 0; i < domain.length; i++) {
    hash = Math.imul(hash ^ domain.charCodeAt(i), 31);
  }
  return tones[(Math.imul(hash, 0x9e3779b1) >>> 0) % tones.length];
}

const folder = 'M5 10Q5 7.5 7.5 7.5H13.6Q15.1 7.5 16.05 8.6L17.35 10.2Q18.2 11.2 19.5 11.2H32.4Q35 11.2 35 13.8V31Q35 34 32 34H8Q5 34 5 31Z';
const cloud = 'M12.2 22.7A5.2 5.2 0 1 1 13.48 12.46A6.8 6.8 0 0 1 26.99 13.07A4.8 4.8 0 1 1 27.8 22.6Z';
const pocket = 'M5 18.6Q5 17.5 6.05 18.02L18.25 24.15Q20 25.05 21.75 24.15L33.95 18.02Q35 17.5 35 18.6V31Q35 34 32 34H8Q5 34 5 31Z';

export const AccountMark = memo(function AccountMark({ name, custom, size = 'md' }: AccountMarkProps) {
  const gradient = useId();
  const raw = name.trim().replace(/^@+/, '');
  const domain = (custom && raw.includes('@') ? raw.slice(raw.lastIndexOf('@') + 1) : raw).toLowerCase();
  const initial = domain.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() || 'M';

  return (
    <svg
      className="account-mark"
      data-size={size}
      data-tone={custom ? domainTone(domain) : 'sky'}
      width="40" height="40" viewBox="0 0 40 40"
      fill="none" strokeLinejoin="round" strokeLinecap="round"
      aria-hidden="true" focusable="false"
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="var(--mark-top)" />
          <stop offset="1" stopColor="var(--mark-color)" />
        </linearGradient>
      </defs>
      <g className="am-layer am-layer-back">
        <path d={custom ? folder : cloud} fill={custom ? 'var(--mark-back)' : 'var(--mark-color)'} />
        <path d={custom ? 'M8 9.45H12.6' : 'M15.5 10.35A5.75 5.75 0 0 1 24.65 10.3'} stroke="white" opacity=".48" />
      </g>
      <g className="am-layer am-layer-sheet">
        <rect x="8.6" y={custom ? 9 : 14} width="22.8" height={custom ? 20 : 15} rx="2.5"
          fill="white" stroke="var(--mark-color)" strokeOpacity=".32" />
        {custom ? (
          <text x="20" y="21" textAnchor="middle" fontSize="13" fontWeight="700" fill="currentColor">{initial}</text>
        ) : (
          <g stroke="currentColor" strokeWidth="1.5">
            <path d="M13 17.6H22" />
            <path d="M13 20.5H27" opacity=".38" />
          </g>
        )}
      </g>
      <g className="am-layer am-layer-front">
        <path d={pocket} fill="var(--mark-side)" />
        <path d="M35 18.6V31Q35 34 32 34H20V24.6Q20.88 24.6 21.75 24.15L33.95 18.02Q35 17.5 35 18.6Z" fill="var(--mark-color)" />
        <path d="M5.75 33.25L16 23.02L18.25 24.15Q20 25.05 21.75 24.15L24 23.02L34.25 33.25Q33.5 34 32 34H8Q6.5 34 5.75 33.25Z"
          fill={`url(#${gradient})`} />
        <path d="M6 18.55L18.25 24.68Q20 25.58 21.75 24.68L34 18.55" stroke="white" opacity=".55" />
      </g>
    </svg>
  );
});
