// Only cache module code. Login and dialog data are still read on open.
export function sharedImport<T>(load: () => Promise<T>) {
  let current: Promise<T> | undefined;
  return Object.assign(() => {
    current ??= load().catch(error => {
      current = undefined;
      throw error;
    });
    return current;
  }, { started: () => !!current });
}
