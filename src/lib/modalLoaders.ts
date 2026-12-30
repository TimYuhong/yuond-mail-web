import { sharedImport } from './lazyStyles';

export const modalLoaders = {
  account: sharedImport(() => import('../components/AccountModal').then(m => m.AccountModal)),
  onboard: sharedImport(() => import('../components/DomainOnboardModal').then(m => m.DomainOnboardModal)),
  relay: sharedImport(() => import('../components/MaddyRelayModal').then(m => m.MaddyRelayModal)),
  alias: sharedImport(() => import('../components/AliasCreateModal').then(m => m.AliasCreateModal)),
};

export type ModalKey = keyof typeof modalLoaders;
