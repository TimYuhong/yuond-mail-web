import { allMail, inboxBookmarks, type HistoryPage, type InboxFilter } from './inboxHistory.ts';

// Keep the current route on screen while a short, user-initiated list read
// is in flight. The page always owns its normal loading/error/retry path.
// This object holds no rows and does not extend the directory cache TTL.
export class ListNavigation {
  private pending?: { path: string; wait?: Promise<void>; controller: AbortController };

  waitFor(path: string) {
    return this.pending?.path === path ? this.pending.wait : undefined;
  }

  cancel() {
    this.pending?.controller.abort();
    this.pending = undefined;
  }

  start(path: string, read: (signal: AbortSignal) => Promise<unknown>) {
    if (this.pending?.path === path) return;
    this.cancel();
    const controller = new AbortController();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    this.pending = { path, controller, wait };
    // On a slow network show the existing skeleton and let the page subscribe
    // to the same request. Never hold navigation hostage to a stalled fetch.
    const timer = setTimeout(() => {
      if (this.pending?.controller === controller) this.pending.wait = undefined;
      release();
    }, 350);
    const finish = () => {
      clearTimeout(timer);
      if (this.pending?.controller === controller) this.pending = undefined;
      release();
    };
    controller.signal.addEventListener('abort', finish, { once: true });
    read(controller.signal).then(finish, finish);
  }
}

// Hand a single click's read to the incoming inbox. A cache of the previous
// page would either lose the pinned cursor or replay stale read flags.
export class InboxNavigation {
  private incoming?: {
    scope: object;
    filter: InboxFilter;
    cursor: string | null;
    owner: AbortController;
    page: Promise<HistoryPage>;
    expiry: ReturnType<typeof setTimeout>;
  };

  cancel() {
    if (!this.incoming) return;
    clearTimeout(this.incoming.expiry);
    this.incoming.owner.abort();
    this.incoming = undefined;
  }

  start(scope: object, read: (filter: InboxFilter, cursor: string | null, signal: AbortSignal) => Promise<HistoryPage>) {
    if (this.incoming?.scope === scope) return;
    this.cancel();
    const bookmark = inboxBookmarks.get(scope);
    const filter = bookmark?.filter ?? allMail;
    const cursor = bookmark?.cursors.at(-1) ?? null;
    const owner = new AbortController();
    const page = read(filter, cursor, owner.signal);
    // The route may still be importing when an error arrives. Deliver it to
    // the original request's error UI, without a silent retry or rejection.
    void page.catch(() => {});
    const expiry = setTimeout(() => this.cancel(), 4000);
    this.incoming = { scope, filter, cursor, owner, page, expiry };
  }

  take(scope: object, filter: InboxFilter, cursor: string | null, signal: AbortSignal) {
    const entry = this.incoming;
    if (!entry || entry.scope !== scope) return;
    if (entry.filter !== filter || entry.cursor !== cursor || signal.aborted) {
      this.cancel();
      return;
    }
    this.incoming = undefined;
    clearTimeout(entry.expiry);
    const abort = () => entry.owner.abort();
    signal.addEventListener('abort', abort, { once: true });
    return entry.page.finally(() => signal.removeEventListener('abort', abort));
  }
}
