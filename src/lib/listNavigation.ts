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
