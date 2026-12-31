import { useState, type ReactElement } from 'react';
import { getMailBoxBase } from '../lib/runtime';
import { createSenderIconFailures } from '../lib/senderIconFailures';

const failures = createSenderIconFailures();

// Keyed by domain so a completed image cannot be reused for another sender.
export function SenderIcon({ domain, children }: { domain: string; children: ReactElement }) {
  const [state, setState] = useState<'pending' | 'ready' | 'failed'>(() =>
    failures.has(domain) ? 'failed' : 'pending');
  if (state === 'failed' || typeof window === 'undefined') return children;
  const src = new URL(`${getMailBoxBase()}/sender-icon?domain=${encodeURIComponent(domain)}`, window.location.origin);
  if (src.origin !== window.location.origin) return children;
  return (
    <span style={{ position: 'relative', display: 'grid', placeItems: 'center', width: '100%', height: '100%' }}>
      {state === 'pending' && children}
      <img src={src.href} alt="" width="22" height="22" loading="lazy" decoding="async" fetchPriority="low"
        referrerPolicy="no-referrer"
        onLoad={() => { failures.forget(domain); setState('ready'); }}
        onError={() => {
          if (navigator.onLine !== false) failures.record(domain);
          setState('failed');
        }}
        style={{ position: 'absolute', objectFit: 'contain', opacity: state === 'ready' ? 1 : 0 }} />
    </span>
  );
}
