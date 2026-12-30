import { memo, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ArrowLeft, ArrowRight, Inbox, MailOpen } from 'lucide-react';
import { Toaster } from 'sonner';
import './theme.css';
import { ConsoleEmptyState } from '@/components/ConsoleEmptyState';
import { ConsoleRefresh } from '@/components/ConsoleRefresh';
import { HistoryDivider } from '@/components/HistoryDivider';
import { InboxReader } from '@/components/InboxReader';
import { InlineCopyButton } from '@/components/InlineCopyButton';
import { ListHoverPill } from '@/components/ListHoverPill';
import { MailActiveBackground } from '@/components/MailActiveBackground';
import { MailCode } from '@/components/MailCode';
import { SenderMark } from '@/components/SenderMark';
import { YuondMark } from '@/components/YuondMark';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { formatShortTime } from '@/lib/format';
import { appendMailPage } from '@/lib/mailEvents';
import type { CachedMailContent } from '@/lib/mailCache';
import { parseSender } from '@/lib/mailSender';
import type { MailListItem } from '@/lib/types';
import { createReader, currentLink, openPath, type Page } from './reader';
import './reader.css';

const dark = matchMedia('(prefers-color-scheme: dark)');
const compact = matchMedia('(max-width: 767px), (max-width: 1023px) and (max-height: 500px)');
function theme() { document.documentElement.classList.toggle('dark', dark.matches); }
theme();
dark.addEventListener('change', theme);

function Entry({ expired }: { expired: boolean }) {
  const [error, setError] = useState('');
  function open(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const path = openPath(String(new FormData(e.currentTarget).get('link') || ''));
    if (path) location.replace(path);
    else setError('请检查链接、短码或令牌。');
  }
  return (
    <main className="reader-entry">
      <form onSubmit={open} autoComplete="off">
        <div className="reader-brand"><YuondMark size={28} /> Yuond Mail</div>
        <h1>{expired ? '链接已失效' : '打开收件箱'}</h1>
        <label htmlFor="link">{expired ? '请使用新的看信链接或令牌。' : '粘贴看信链接、短码或令牌'}</label>
        <Input id="link" name="link" type="password" required autoComplete="off" spellCheck={false}
          placeholder="看信链接、短码或 icm_ 令牌" aria-describedby="link-error" />
        {error && <p id="link-error" role="alert">{error}</p>}
        <Button type="submit" className="w-full">打开收件箱 <ArrowRight size={16} /></Button>
      </form>
    </main>
  );
}

const Row = memo(function Row({ item, selected, read, choose, warm }: {
  item: MailListItem; selected: boolean; read: boolean;
  choose: (id: number) => void; warm: (id: number | null) => void;
}) {
  const sender = parseSender(item.from || '');
  const name = sender.name || sender.email || sender.full || '未知发件人';
  return (
    <li className="reader-row" data-selected={selected || undefined} onPointerLeave={() => warm(null)}
      onPointerEnter={e => { if (e.pointerType === 'mouse') warm(item.id); }}>
      {selected && <MailActiveBackground scope="history" />}
      <button type="button" className="reader-open" aria-current={selected || undefined}
        onClick={() => choose(item.id)}>
        <SenderMark sender={name} />
        <strong dir="auto">{name}</strong>
        <time dateTime={item.received_at}>{formatShortTime(item.received_at)}</time>
        <span dir="auto">{item.subject || '（无主题）'}</span>
        {!read && <i aria-label="未读" />}
      </button>
      {item.otp && <MailCode code={item.otp} messageId={item.id} />}
    </li>
  );
});

function PublicMail({ reader }: { reader: ReturnType<typeof createReader> }) {
  const [page, setPage] = useState<Page>();
  const [singlePane, setSinglePane] = useState(compact.matches);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const [content, setContent] = useState<CachedMailContent>();
  const [failure, setFailure] = useState(false);
  const [mode, setMode] = useState<'html' | 'text'>('html');
  const [retry, setRetry] = useState(0);
  const [live, setLive] = useState(false);
  const list = useRef<Page | undefined>(undefined);
  const running = useRef(false);
  const pending = useRef(false);
  const changed = useRef(0);
  const loaded = useRef(0);
  const visited = useRef(new Set<number>());
  const prefetch = useRef<AbortController | null>(null);
  const initial = useRef(true);
  const selected = useRef<HTMLButtonElement | null>(null);

  const choose = useCallback((id: number | null) => {
    if (id && compact.matches) selected.current = document.activeElement as HTMLButtonElement;
    setActive(id);
    if (!id) requestAnimationFrame(() => selected.current?.focus({ preventScroll: true }));
  }, []);

  const warm = useCallback((id: number | null) => {
    prefetch.current?.abort();
    if (!id || !list.current) return;
    const controller = new AbortController();
    prefetch.current = controller;
    const address = list.current.address;
    const timer = setTimeout(() => {
      void reader.detail(address, id, controller.signal).catch(() => {});
    }, 130);
    controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }, [reader]);

  const refresh = useCallback(async (cursor = '') => {
    if (running.current) {
      if (!cursor) pending.current = true;
      return;
    }
    const version = changed.current;
    if (version !== loaded.current) cursor = '';
    running.current = true;
    setBusy(true);
    try {
      const data = await reader.page(cursor);
      if (version !== changed.current) return;
      // A deletion can invalidate any loaded tail or cached letter. Only a
      // regular first-page refresh may preserve the previous page boundary.
      const reset = loaded.current !== version;
      if (reset) {
        loaded.current = version;
        reader.invalidate();
        setRetry(x => x + 1);
      }
      const previous = reset ? undefined : list.current;
      if (list.current && data.address !== list.current.address) return reader.revoke();
      if (cursor && previous) {
        data.messages = appendMailPage(previous.messages, data.messages);
      } else if (previous && data.next_cursor && previous.messages.length > data.messages.length) {
        // Retain the already loaded tail only if there is a continuous boundary.
        const boundary = previous.messages.findIndex(m => m.id === data.messages.at(-1)?.id);
        if (boundary >= 0) {
          data.messages.push(...previous.messages.slice(boundary + 1));
          data.next_cursor = previous.next_cursor;
        }
      }
      const first = initial.current;
      if (data.messages.length) initial.current = false;
      list.current = data;
      setPage(data);
      setActive(current => {
        if (current && data.messages.some(m => m.id === current)) return current;
        return (first || current) && !compact.matches ? data.messages[0]?.id ?? null : null;
      });
      setError(false);
    } catch {
      setError(true);
    } finally {
      running.current = false;
      setBusy(false);
      if (pending.current) {
        pending.current = false;
        void refresh();
      }
    }
  }, [reader]);

  useEffect(() => {
    void refresh();
    const stream = typeof EventSource !== 'undefined' ? new EventSource(reader.events) : null;
    let online = false;
    let timer: number | undefined;
    function schedule() {
      if (timer != null) return;
      timer = window.setTimeout(() => { timer = undefined; void refresh(); }, 150);
    }
    stream?.addEventListener('ready', () => {
      online = true;
      setLive(true);
      if (list.current) schedule();
    });
    stream?.addEventListener('new_mail', schedule);
    stream?.addEventListener('mailbox_changed', () => { changed.current++; schedule(); });
    stream?.addEventListener('revoked', reader.revoke);
    stream?.addEventListener('error', () => {
      online = false;
      setLive(false);
      schedule();
    });
    const fallback = setInterval(() => { if (!online && !document.hidden) schedule(); }, 10000);
    function visible() { if (!document.hidden) schedule(); }
    function back(e: KeyboardEvent) { if (e.key === 'Escape' && compact.matches) choose(null); }
    function resize() { setSinglePane(compact.matches); }
    compact.addEventListener('change', resize);
    document.addEventListener('visibilitychange', visible);
    document.addEventListener('keydown', back);
    return () => {
      stream?.close();
      pending.current = false;
      clearInterval(fallback);
      clearTimeout(timer);
      warm(null);
      reader.dispose();
      compact.removeEventListener('change', resize);
      document.removeEventListener('visibilitychange', visible);
      document.removeEventListener('keydown', back);
    };
  }, [reader, refresh, choose, warm]);

  const address = page?.address || '';
  useEffect(() => {
    setFailure(false);
    setContent(undefined);
    setMode('html');
    if (!active || !address) return;
    const controller = new AbortController();
    void reader.detail(address, active, controller.signal).then(({ content }) => {
      if (controller.signal.aborted) return;
      visited.current.add(active);
      setContent(content);
    }).catch(() => { if (!controller.signal.aborted) setFailure(true); });
    return () => controller.abort();
  }, [address, active, reader, retry]);

  const detail = content?.detail.id === active ? content : undefined;
  return (
    <main className="public-reader mail-page" data-open={!!active}>
      <header className="reader-top">
        {active && <Button className="reader-back" variant="ghost" size="sm" aria-label="返回列表" onClick={() => choose(null)}><ArrowLeft /></Button>}
        <div className="reader-brand"><YuondMark size={26} /><span>Yuond Mail</span></div>
        <bdi dir="ltr" title={address}>{address || '收件箱'}</bdi>
        {address && <InlineCopyButton variant="ghost" label="复制邮箱地址" value={address} />}
        <ConsoleRefresh label="刷新邮件" busy={busy} onClick={() => void refresh()} />
      </header>
      <div className="history-workspace">
        <aside id="inbox-history" className="reader-list" inert={singlePane && !!active} aria-label="邮件列表">
          <div className="reader-list-title"><strong>收件箱</strong><span role="status">{error ? '加载失败，请刷新' : live ? '实时接收' : '定时更新'}</span></div>
          <ScrollArea className="reader-scroll">
            <ul>
              {page?.messages.map(m => <Row key={m.id} item={m} selected={m.id === active}
                read={!m.unread || visited.current.has(m.id)} choose={choose} warm={warm} />)}
              <ListHoverPill tag="li" selector=".reader-row" />
            </ul>
            {page?.next_cursor && <Button variant="ghost" className="w-full" disabled={busy}
              onClick={() => void refresh(page.next_cursor || '')}>加载更多</Button>}
            {!page?.messages.length && <ConsoleEmptyState icon={<Inbox />} title={busy ? '正在获取邮件' : error ? '暂时无法收取邮件' : '暂无邮件'} />}
          </ScrollArea>
        </aside>
        <HistoryDivider />
        <article data-active={active || undefined} aria-label="邮件正文" className="reader-article history-reader">
          {!active ? <ConsoleEmptyState icon={<MailOpen />} title="选择要阅读的邮件" />
            : detail ? <InboxReader key={active} embedded loading={false} address={address} detail={detail.detail}
              html={detail.html} htmlPending={false} viewMode={mode} onViewMode={setMode} canDelete={false} onDelete={() => {}} />
            : failure ? <ConsoleEmptyState icon={<Inbox />} title="暂时无法读取邮件"
              actions={<Button variant="outline" onClick={() => setRetry(x => x + 1)}>重新读取</Button>} />
            : <div role="status" aria-label="正在读取邮件" className="history-reader-loading grid gap-4 p-6"><Skeleton className="h-5 w-2/5" /><Skeleton className="h-3 w-5/6" /></div>}
        </article>
      </div>
    </main>
  );
}

function App() {
  const [expired, setExpired] = useState(document.documentElement.dataset.yuondReader === 'expired');
  const [reader, setReader] = useState(() => {
    const link = currentLink();
    return link && !expired ? createReader(link, () => setExpired(true)) : null;
  });
  useEffect(() => {
    if (expired) setReader(null);
    // Never restore cached mail or codes from a back-forward snapshot.
    function hide() { flushSync(() => setReader(null)); }
    function restore(e: PageTransitionEvent) {
      const link = currentLink();
      if (e.persisted && !expired && link) setReader(createReader(link, () => setExpired(true)));
    }
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
    };
  }, [expired]);
  return reader && !expired ? <><PublicMail reader={reader} /><Toaster /></> : <Entry expired={expired} />;
}

createRoot(document.getElementById('root')!).render(<App />);
