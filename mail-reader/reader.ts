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
  // Reader traffic stays GET-only. Correlate visible rows locally using an
  // opaque stream ticket, without sending guest identities back to analytics.
  const arrivals = new Map<number,{ id:string; at:number; sent:number }>();
  const forgetArrivals = () => arrivals.clear();
  function noteArrival(id:number, trace?:{id?:unknown;sent_ms?:unknown}) {
    if (typeof trace?.id !== 'string' || !/^[0-9a-f]{32}$/.test(trace.id) ||
        typeof trace.sent_ms !== 'number' || !Number.isSafeInteger(trace.sent_ms) ||
        trace.sent_ms <= 0 || arrivals.has(id)) return;
    if (arrivals.size >= 64) arrivals.delete(arrivals.keys().next().value!);
    arrivals.set(id,{id:trace.id,at:performance.now(),sent:trace.sent_ms});
  }
  function measureRows(rows: Page['messages']) {
    if (!arrivals.size || lifetime.signal.aborted || document.hidden) return;
    const buttons = document.querySelectorAll<HTMLButtonElement>('.reader-list .reader-open');
    rows.forEach((row,i) => {
      const stamp = arrivals.get(row.id);
      if (!stamp) return;
      arrivals.delete(row.id);
      const button=buttons[i];
      if (!button || button.disabled || button.closest('[inert]') || performance.now()-stamp.at>60000) return;
      const r = button.getBoundingClientRect();
      if (!r.width || !r.height || !button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) return;
      try {
        const name='yuond.reader.visible';
        if (performance.getEntriesByName(name,'measure').length >= 64) performance.clearMeasures(name);
        performance.measure(name,{start:stamp.at,detail:{id:stamp.id,sent_ms:stamp.sent}});
      } catch { /* Older Performance APIs do not affect delivery. */ }
    });
  }
  function dispose() {
    forgetArrivals();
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

  return { page, detail, dispose, revoke, noteArrival, measureRows, forgetArrivals, signal: lifetime.signal, invalidate: () => cache.clearAll(), events: endpoint('/events', {timing:'1'}) };
}
