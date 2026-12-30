import { motion } from 'motion/react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import './mail-active-background.css';

const ACTIVE_SPRING = { type: 'spring' as const, stiffness: 540, damping: 44, mass: 0.7 };

// Only the selected row participates in projection. A drawer can be open over
// the inbox or a directory, so their moving backgrounds must never cross.
export function MailActiveBackground({ scope }: { scope: 'drawer' | 'history' | 'mailbox' | 'folder' }) {
  const reduced = usePrefersReducedMotion();
  return (
    <motion.span
      aria-hidden="true"
      layoutId={`mail-active-${scope}`}
      className="inbox-message-active-bg"
      transition={reduced ? { duration: 0 } : ACTIVE_SPRING}
    />
  );
}
