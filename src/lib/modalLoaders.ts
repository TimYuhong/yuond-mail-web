// Only cache module code. Form data is still read on open, by each dialog.
function shared<T>(load: () => Promise<T>) {
  let current: Promise<T> | undefined;
  return Object.assign(() => {
    current ??= load().catch(error => {
      current = undefined;
      throw error;
    });
    return current;
  }, { started: () => !!current });
}

export const modalLoaders = {
  account: shared(() => import('../components/AccountModal').then(m => m.AccountModal)),
  onboard: shared(() => import('../components/DomainOnboardModal').then(m => m.DomainOnboardModal)),
  relay: shared(() => import('../components/MaddyRelayModal').then(m => m.MaddyRelayModal)),
  alias: shared(() => import('../components/AliasCreateModal').then(m => m.AliasCreateModal)),
};

export type ModalKey = keyof typeof modalLoaders;
