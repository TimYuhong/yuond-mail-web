// Local presentation hints only. Never fetch an avatar or use a mark as proof of identity.
export type SenderBrand = 'openai' | 'google' | 'microsoft' | 'apple' | 'telegram' | 'github'
  | 'figma' | 'cloudflare' | 'notion' | 'calendar' | 'yuond' | 'other';

const domains = new Map<string, SenderBrand>([
  ['openai.com', 'openai'], ['chatgpt.com', 'openai'],
  ['google.com', 'google'], ['microsoft.com', 'microsoft'],
  ['apple.com', 'apple'], ['telegram.org', 'telegram'],
  ['github.com', 'github'], ['figma.com', 'figma'],
  ['cloudflare.com', 'cloudflare'], ['notion.so', 'notion'], ['notion.com', 'notion'],
]);

const labels = new Map<string, SenderBrand>([
  ['chatgpt', 'openai'], ['chatgpt team', 'openai'], ['openai platform', 'openai'],
  ['yuond', 'yuond'], ['yuond mail', 'yuond'],
  ['calendar', 'calendar'], ['google calendar', 'calendar'],
  ['microsoft account team', 'microsoft'], ['apple id', 'apple'], ['apple account', 'apple'],
]);
for (const brand of domains.values()) labels.set(brand, brand);

export function senderBrand(sender: string, email?: string): SenderBrand {
  const name = sender.trim().toLowerCase().replace(/^"([^"]+)"$/, '$1');
  const address = (email || (name.includes('@') ? name : '')).trim().toLowerCase();
  // Recent-arrival notifications may only carry a redacted display name.
  if (!address) return labels.get(name) ?? 'other';
  if (address.length > 320) return 'other';
  const match = /^([^@\s<>,;]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/.exec(address);
  if (!match) return 'other';
  const [, local, host] = match;
  if (host === 'privaterelay.appleid.com' || (host === 'icloud.com' && local.includes('_at_'))) {
    if (/_at_(?:[a-z0-9-]+[._])*(?:openai|chatgpt)[._]com(?:_[a-z0-9-]+)?$/.test(local)) return 'openai';
    return labels.get(name) ?? 'other';
  }
  // Match whole domain labels. Personal Gmail, Outlook and iCloud accounts are not brands.
  const domain = host.split('.').slice(-2).join('.');
  const brand = domains.get(domain);
  if (brand === 'google' && labels.get(name) === 'calendar') return 'calendar';
  return brand ?? 'other';
}
