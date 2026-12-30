import type { createReader, Page } from './reader';

type Stream = EventTarget & { close(): void; readonly readyState: number };
const CLOSED = 2; // EventSource.CLOSED, including environments without native SSE.
interface Browser {
  window: EventTarget;
  document: EventTarget & { readonly hidden: boolean };
  online(): boolean;
  connect(url: string): Stream | undefined;
}
interface View {
  current(): Page | undefined;
  publish(page: Page, append: boolean, reset: boolean): void;
  live(value: boolean): void;
  busy(value: boolean): void;
  error(value: boolean): void;
}

// The public stream is only an invalidation signal. Only an authenticated
// page read may add mail to the UI, even when a push contains the whole row.
export function startPublicSync(reader: ReturnType<typeof createReader>, view: View, browser: Browser = {
  window, document, online: () => navigator.onLine,
  connect: url => typeof EventSource === 'undefined' ? undefined : new EventSource(url),
}) {
  let stream: Stream | undefined;
  let request: AbortController | undefined;
  let live = false;
  let subscribed = false;
  let offline = false;
  let stopped = reader.signal.aborted;
  let pending = false;
  let revision = 0;
  let published = 0;
  let retries = 0;
  let nextStart = 0;
  let urgent = false;
  let nextLive = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  const visible = () => !stopped && !offline && !browser.document.hidden;

  function schedule(mail = false) {
    if (!visible()) return;
    if (mail && !urgent) {
      urgent = true;
      clearTimeout(timer);
      timer = undefined;
    }
    if (request) {
      pending = true;
      return;
    }
    if (timer !== undefined && !retries) return;
    clearTimeout(timer);
    retries = 0;
    // An isolated insert needs no artificial 100 ms delay. Bound follow-ups
    // while a burst is still in flight, with a single trailing list request.
    const delay = urgent ? Math.max(0, Math.min(150, nextLive - Date.now())) :
      Math.max(100, Math.min(500, nextStart - Date.now()));
    timer = setTimeout(() => {
      if (urgent) nextLive = Date.now() + 150;
      urgent = false;
      nextStart = Date.now() + 500;
      void refresh();
    }, delay);
  }

  async function refresh(cursor = '', retry = false) {
    if (stopped || offline) return;
    if (request) {
      if (!cursor) pending = true;
      return;
    }
    if (!retry) retries = 0;
    const version = revision;
    const reset = version !== published;
    const previous = view.current();
    // After a stream gap the loaded tail might contain deleted deliveries.
    // Re-read the visible range in one bounded query, never follow all cursors.
    if (reset) cursor = '';
    const limit = reset && previous ? Math.min(200, Math.max(20, previous.messages.length)) : 20;
    pending = Boolean(cursor && timer !== undefined);
    clearTimeout(timer);
    timer = undefined;
    const owner = new AbortController();
    request = owner;
    view.busy(true);
    try {
      const page = await reader.page(cursor, owner.signal, limit);
      if (owner.signal.aborted || version !== revision) return;
      if (previous && previous.address !== page.address) return reader.revoke();
      published = version;
      retries = 0;
      view.publish(page, Boolean(cursor), reset);
      view.error(false);
    } catch {
      if (owner.signal.aborted || version !== revision) return;
      view.error(true);
      if (!cursor && !pending && visible() && retries < 2) {
        timer = setTimeout(() => void refresh('', true), ++retries * 1000);
      }
    } finally {
      if (request === owner) {
        request = undefined;
        view.busy(false);
        if (pending) schedule();
      }
    }
  }

  // A healthy subscription has no periodic work. CONNECTING retries natively,
  // while a terminal CLOSED stream needs a replacement.
  function armFallback() {
    if (!visible() || live || fallback !== undefined) return;
    fallback = setTimeout(() => {
      fallback = undefined;
      schedule();
      armFallback();
    }, 10_000);
  }
  function close() {
    const old = stream;
    stream = undefined;
    old?.close();
  }
  function connect() {
    if (!visible() || stream || reconnect !== undefined) return;
    armFallback();
    // Policy or platform restrictions may reject the constructor itself.
    try { stream = browser.connect(reader.events); } catch { return; }
    const source = stream;
    if (!source) return;
    source.addEventListener('ready', () => {
      if (stream !== source || live) return;
      // The last fallback read can predate a deletion during the gap.
      if (subscribed) revision++;
      subscribed = true;
      live = true;
      view.live(true);
      clearTimeout(fallback);
      fallback = undefined;
      // The first request may have taken its snapshot before subscription.
      // Queue a trailing read even when no response has been published yet.
      schedule();
    });
    source.addEventListener('new_mail', event => {
      if (stream !== source) return;
      try {
        const payload = JSON.parse((event as MessageEvent).data);
        const id = payload?.message?.id;
        if (Number.isSafeInteger(id) && view.current()?.messages.some(row => row.id === id)) return;
        if (visible() && Number.isSafeInteger(id) && id > 0) {
          reader.noteArrival(id,payload.trace);
          schedule(true);
          return;
        }
      } catch { /* An unknown signal still warrants a read. */ }
      schedule();
    });
    source.addEventListener('mailbox_changed', () => {
      if (stream !== source) return;
      revision++;
      schedule();
    });
    source.addEventListener('revoked', () => {
      if (stream === source) reader.revoke();
    });
    source.addEventListener('error', () => {
      if (stream !== source) return;
      if (live) {
        live = false;
        reader.forgetArrivals();
        view.live(false);
        revision++;
        schedule();
      }
      if (source.readyState === CLOSED) {
        close();
        if (visible()) reconnect = setTimeout(() => {
          reconnect = undefined;
          connect();
        }, 5000);
      }
      armFallback();
    });
  }

  function pause() {
    reader.forgetArrivals();
    urgent = false;
    clearTimeout(timer);
    clearTimeout(fallback);
    clearTimeout(reconnect);
    timer = fallback = reconnect = undefined;
    pending = false;
    retries = 0;
  }
  function onOffline() {
    if (offline) return;
    offline = true;
    pause();
    close();
    live = false;
    revision++;
    request?.abort();
    view.live(false);
  }
  function resume() {
    if (!visible()) return;
    if (stream?.readyState === CLOSED) {
      close();
      live = false;
      revision++;
      view.live(false);
    }
    connect();
    armFallback();
    schedule();
  }
  function onOnline() {
    if (!offline) return;
    offline = false;
    resume();
  }
  function visibility() {
    if (browser.document.hidden) return pause();
    if (offline && browser.online()) offline = false;
    resume();
  }
  function stop() {
    stopped = true;
    pause();
    close();
    request?.abort();
    request = undefined;
    browser.window.removeEventListener('offline', onOffline);
    browser.window.removeEventListener('online', onOnline);
    browser.document.removeEventListener('visibilitychange', visibility);
  }
  if (!stopped) {
    reader.signal.addEventListener('abort', stop, { once: true });
    browser.window.addEventListener('offline', onOffline);
    browser.window.addEventListener('online', onOnline);
    browser.document.addEventListener('visibilitychange', visibility);
    if (visible()) {
      void refresh();
      connect();
    }
  }
  return refresh;
}
