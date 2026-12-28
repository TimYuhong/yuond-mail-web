import { useId } from 'react';
import './vault-folder-mark.css';

const folder = 'M3.5 9.5A2.5 2.5 0 0 1 6 7h7.3c1.2 0 1.8 3 3.5 3h13a2.7 2.7 0 0 1 2.7 2.7V27a3.2 3.2 0 0 1-3.2 3.2H6.7A3.2 3.2 0 0 1 3.5 27Z';
const pocket = 'M3.5 16.4A2.4 2.4 0 0 1 5.9 14h24.2a2.4 2.4 0 0 1 2.4 2.4V27a3.2 3.2 0 0 1-3.2 3.2H6.7A3.2 3.2 0 0 1 3.5 27Z';

export function VaultFolderMark({ stacked = false }: { stacked?: boolean }) {
  const gradient = useId();
  return (
    <svg className="vault-folder-mark" width="36" height="36" viewBox="0 0 36 36"
      fill="none" strokeLinecap="round" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="var(--folder-top)" />
          <stop offset=".56" stopColor="var(--folder-mid)" />
          <stop offset="1" stopColor="var(--folder-bottom)" />
        </linearGradient>
      </defs>
      {stacked && (
        <g transform="translate(4.6 -2) scale(.89)">
          <path d={folder} fill="var(--folder-bottom)" />
          <rect x="6" y="11" width="24" height="13" rx="1.8" fill="white" />
          <path d={pocket} fill="var(--folder-mid)" />
        </g>
      )}
      <g transform={stacked ? 'translate(-.2 3.4) scale(.91)' : undefined}>
        <ellipse cx="18" cy="31.6" rx="12.6" ry="1.3" fill="var(--folder-back)" opacity=".16" />
        <path d={folder} fill="var(--folder-back)" />
        <path d="M6.5 8h6" stroke="white" opacity=".44" />
        <g className="vault-folder-paper">
          <rect x="7.4" y="10.5" width="21.2" height="13.2" rx="1.7" fill="white" opacity=".7" />
          <rect x="6.1" y="12" width="23.8" height="14.2" rx="1.8" fill="white" />
          <path d="M9.2 14.6h12.3M9.2 17h8" stroke="var(--folder-mid)" opacity=".44" />
        </g>
        <g className="vault-folder-pocket">
          <path d={pocket} fill={`url(#${gradient})`} />
          <path d="M5.6 14.6h24.8" stroke="white" opacity=".7" />
          <path d="M6.8 29.5h22" stroke="white" opacity=".24" />
        </g>
      </g>
    </svg>
  );
}
