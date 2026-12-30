import { MailContentCache } from '../src/lib/mailCache.ts';
import { readSnapshot } from '../src/lib/mailRefresh.ts';
import type { MailDetail, MailListResponse } from '@/lib/types';

const tokenBase = '/api/v1/view';

// A pasted link chooses a credential only. Its host and other query parameters
// never become a fetch, navigation target or a referrer.
export function openPath(value: string) {
  const raw = value.trim();
  const code = raw.match(/\/(?:html|json)\/([A-Za-z0-9]{8,16})(?:[?#/]|$)/)?.[1];
  if (code) return '/html/' + code;
  const token = raw.match(/icm_[A-Za-z0-9_-]{20,}/)?.[0];
  if (token) return tokenBase + '?token=' + encodeURIComponent(token);
  return /^[A-Za-z0-9]{8,16}$/.test(raw) ? '/html/' + raw : '';
}

export function currentLink() {
  const code = location.pathname.match(/^\/html\/([A-Za-z0-9]{8,16})\/?$/)?.[1];
  const token = new URLSearchParams(location.search).get('token')?.trim();
  if (code) return { base: '/html/' + code, token: '' };
  if (location.pathname === tokenBase && token) return { base: tokenBase, token };
}

export type Page = Pick<MailListResponse, 'address' | 'messages' | 'next_cursor'>;

export function createReader(link: NonNullable<ReturnType<typeof currentLink>>, onRevoke: () => void) {
  const cache = new MailContentCache({ maxEntries: 24 });
  const lifetime = new AbortController();
  function dispose() {
    lifetime.abort();
    cache.clearAll();
  }
  function revoke() {
    if (!lifetime.signal.aborted) {
      dispose();
      onRevoke();
    }
  }
  function endpoint(suffix: string, params: Record<string, string> = {}) {
    const query = new URLSearchParams(params);
    if (link.token) query.set('token', link.token);
    return link.base + suffix + (query.size ? '?' + query.toString() : '');
  }

  function read(path: string, owner: AbortSignal, html = false) {
    return readSnapshot(owner, async signal => {
      const res = await fetch(path, {
        signal, credentials: 'omit', cache: 'no-store', redirect: 'error',
        mode: 'same-origin', referrerPolicy: 'no-referrer',
      });
      if (signal.aborted || lifetime.signal.aborted) throw new DOMException('已退出', 'AbortError');
      if (res.status === 401 || res.status === 403) revoke();
      const mime = res.headers.get('Content-Type')?.split(';')[0].trim();
      if (!res.ok || mime !== (html ? 'text/html' : 'application/json')) throw Error('邮件暂不可用');
      return html ? res.text() : res.json();
    });
  }

  function detail(address: string, id: number, signal: AbortSignal) {
    if (lifetime.signal.aborted) return Promise.reject(new DOMException('已退出', 'AbortError'));
    return cache.load(address, id, async inner => {
      const suffix = '/messages/' + id;
      const data: MailDetail = await read(endpoint(suffix, { preview: '1' }), inner);
      if (id !== data.id || address !== data.address) throw Error('收件人不匹配');
      // The legacy html_url may contain the credential. Never cache it or
      // navigate to a URL supplied by the message API.
      const html = data.html || (data.has_html ? await read(endpoint(suffix + '/html'), inner, true) : '');
      const detail = { ...data, alias_id: 0, html: undefined, html_url: '' };
      return { detail, html, htmlResolved: true };
    }, { signal });
  }

  async function page(cursor = '', signal = lifetime.signal, limit = 20): Promise<Page> {
    if (lifetime.signal.aborted) throw new DOMException('已退出', 'AbortError');
    const params: Record<string, string> = { limit: String(limit) };
    if (cursor) params.cursor = cursor;
    const data: Page = await read(endpoint('/messages', params), signal);
    if (!data?.address || !Array.isArray(data.messages)) throw Error('收件箱暂不可用');
    return data;
  }

  return { page, detail, dispose, revoke, signal: lifetime.signal, invalidate: () => cache.clearAll(), events: endpoint('/events') };
}
