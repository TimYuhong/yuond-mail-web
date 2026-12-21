/**
 * Dynamically detects the runtime admin prefix from the current URL pathname.
 * Keeping the prefix dynamic ensures zero private paths or domains are ever committed.
 */
export function detectAdminBase(): string {
  const envBase = (import.meta.env.VITE_ADMIN_BASE || '').trim();
  if (envBase) {
    return envBase.replace(/\/+$/, '');
  }
  const path = typeof window !== 'undefined' ? window.location.pathname : '';
  const match = path.match(/^(\/[^/]+\/admin)(?:\/|$)/);
  if (match) return match[1];
  if (path === '/admin' || path.startsWith('/admin/')) return '/admin';
  return '/admin';
}

export function getApiBase(): string {
  return `${detectAdminBase()}/api/v1`;
}

export function getMailBoxBase(): string {
  return `${getApiBase()}/mail-box`;
}

export function maskAdminPrefix(prefix: string): string {
  const parts = prefix.split('/').filter(Boolean);
  if (parts.length >= 2 && parts[0].length > 8) {
    return `/${parts[0].slice(0, 5)}***/${parts.slice(1).join('/')}`;
  }
  return prefix;
}
