import { useId } from 'react';
import './account-mark.css';

interface AccountMarkProps {
  name: string;
  custom: boolean;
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

export function AccountMark({ name, custom }: AccountMarkProps) {
  const gradient = useId();
  const domain = name.trim().replace(/^@+/, '').toLowerCase();
  const initial = domain.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() || 'M';

  return (
    <svg
      className="account-mark"
      data-tone={custom ? domainTone(domain) : 'sky'}
      width="40" height="40" viewBox="0 0 40 40"
      fill="none" strokeLinejoin="round" strokeLinecap="round"
      aria-hidden="true" focusable="false"
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="var(--mark-top)" />
          <stop offset=".9" stopColor="var(--mark-base)" />
          <stop offset=".91" stopColor="var(--mark-lip)" />
          <stop offset="1" stopColor="var(--mark-base)" />
        </linearGradient>
      </defs>
      <ellipse cx="20" cy="35.4" rx="12.4" ry="1.4" fill="currentColor" opacity=".14" />
      <g className="am-layer am-layer-back">
        <path d={custom ? folder : cloud} fill="currentColor" stroke="var(--mark-edge)" />
        <path d={custom ? 'M8 9.45H12.6' : 'M15.5 10.35A5.75 5.75 0 0 1 24.65 10.3'} stroke="white" opacity=".48" />
      </g>
      <g className="am-layer am-layer-sheet">
        <rect x="8.6" y={custom ? 9 : 14} width="22.8" height={custom ? 20 : 15} rx="2.5"
          fill="var(--mark-paper)" stroke="currentColor" strokeOpacity=".24" />
        {custom ? (
          <text x="20" y="21" textAnchor="middle" fontSize="12" fontWeight="700" fill="currentColor">{initial}</text>
        ) : (
          <g stroke="currentColor" strokeWidth="1.5">
            <path d="M13 17.6H22" />
            <path d="M13 20.5H27" opacity=".38" />
          </g>
        )}
      </g>
      <g className="am-layer am-layer-front">
        <path d={pocket} fill={`url(#${gradient})`} stroke="var(--mark-edge)" />
        <path d="M7.4 33.1L15.2 25.3M32.6 33.1L24.8 25.3" stroke="black" opacity=".14" />
        <path d="M6 18.85L18.25 24.98Q20 25.85 21.75 24.98L34 18.85" stroke="white" opacity=".65" />
      </g>
    </svg>
  );
}
