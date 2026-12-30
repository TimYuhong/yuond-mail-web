import { formatUnreadCount } from '@/lib/format';
import { memo } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight } from 'lucide-react';
import tray from '@/assets/mail-tray.svg';
import unread from '@/assets/mail-unread.svg';
import stack from '@/assets/mail-stack.svg';
import star from '@/assets/mail-star.svg';
import './mail-artwork.css';

const illustrations = { tray, unread, stack, star };
export type MailArt = keyof typeof illustrations;

export const MailArtwork = memo(function MailArtwork({ kind }: { kind: MailArt }) {
  return <img className="mail-art" data-art={kind} width="56" height="52" decoding="async" src={illustrations[kind]} alt="" draggable={false} />;
});

export function MailStatLink({ label, value, to, art }: {
  label: string; value: number | string; to: string; art: MailArt;
}) {
  const countLabel = typeof value === 'number' ? `${label} ${value} 封` : `${label}数量暂未获取`;
  return (
    <Link to={to} data-art={art} className="op-card mail-stat-tile console-lift"
      data-unread={typeof value === 'number' && value > 0 || undefined}
      title={countLabel} aria-label={countLabel}>
      <span className="grid gap-1">
        <small className="flex items-center gap-1">{label}<ArrowUpRight size={13} /></small>
        <strong>{typeof value === 'number' ? formatUnreadCount(value) : value} <small>封</small></strong>
      </span>
      <MailArtwork kind={art} />
    </Link>
  );
}
