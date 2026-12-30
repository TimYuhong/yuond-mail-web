// Presentation hints only. Never use a mark as proof of identity.
export type SenderBrand = 'openai' | 'google' | 'microsoft' | 'apple' | 'telegram' | 'github'
  | 'anthropic' | 'claude' | 'meta' | 'facebook' | 'instagram'
  | 'figma' | 'cloudflare' | 'notion' | 'calendar' | 'yuond' | 'other';

const domains = new Map<string, SenderBrand>([
  ['openai.com', 'openai'], ['chatgpt.com', 'openai'],
  ['anthropic.com', 'anthropic'], ['claude.ai', 'claude'], ['claude.com', 'claude'],
  ['meta.com', 'meta'], ['facebook.com', 'facebook'], ['facebookmail.com', 'facebook'],
  ['instagram.com', 'instagram'],
  ['google.com', 'google'], ['microsoft.com', 'microsoft'],
  ['apple.com', 'apple'], ['telegram.org', 'telegram'],
  ['github.com', 'github'], ['figma.com', 'figma'],
  ['cloudflare.com', 'cloudflare'], ['notion.so', 'notion'], ['notion.com', 'notion'],
]);

const labels = new Map<string, SenderBrand>([
  ['chatgpt', 'openai'], ['chatgpt team', 'openai'], ['openai platform', 'openai'],
  ['claude team', 'claude'], ['the claude team', 'claude'], ['claude by anthropic', 'claude'],
  ['anthropic team', 'anthropic'], ['meta accounts center', 'meta'],
  ['yuond', 'yuond'], ['yuond mail', 'yuond'],
  ['calendar', 'calendar'], ['google calendar', 'calendar'],
  ['microsoft account team', 'microsoft'], ['apple id', 'apple'], ['apple account', 'apple'],
]);
for (const brand of domains.values()) labels.set(brand, brand);

function domainBrand(host: string) {
  return domains.get(host.split('.').slice(-2).join('.'));
}

function senderParts(address: string) {
  if (address.length <= 320) return /^([^@\s<>,;]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/.exec(address);
}

// Only a domain can enter the icon URL. Do not forward the relay local part,
// tracking tokens, an ambiguous Apple suffix or the recipient's own mail provider.
export function senderIconDomain(email?: string) {
  const parts = email && senderParts(email.trim().toLowerCase());
  if (!parts) return;
  const [, local, host] = parts;
  let domain = host;
  if (host === 'icloud.com' || host === 'privaterelay.appleid.com') {
    const at = local.lastIndexOf('_at_');
    if (at <= 0) return;
    const encoded = /^([a-z0-9._-]+?[._](?:com|net|org|co|io|ai|cn|us|uk|jp|de|me|app|dev|xyz|cc|tech|cloud))(?:_(?:[a-z0-9-]+_)?[a-f0-9]{8,})?$/.exec(local.slice(at + 4))?.[1];
    if (!encoded) return;
    domain = encoded.replaceAll('_', '.');
  }
  if (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return;
  if (domainBrand(domain) || /\.(?:test|example|invalid|local|internal|localhost|arpa)$/.test(domain)) return;
  if (/(^|\.)(?:(?:example|gmail|googlemail|icloud|me|mac|outlook|hotmail|live|msn|yahoo|protonmail|qq|foxmail|163|126|139|sina)\.com|example\.(net|org)|yeah\.net|proton\.me|pm\.me|privaterelay\.appleid\.com)$/.test(domain)) return;
  return domain;
}

// Apple replaces dots with underscores and may append a token and a hash.
// Only decode within a relay address. Never scan arbitrary local parts for brands.
function relayBrand(encoded: string) {
  if (!/^[a-z0-9-]+(?:[._][a-z0-9-]+)+$/.test(encoded)) return;
  const parts = encoded.split('_');
  for (let suffix = 0; suffix <= 2 && parts.length; suffix++) {
    const brand = domainBrand(parts.join('.'));
    if (brand) return brand;
    if (suffix === 1 && !/_[a-z0-9-]+_[a-f0-9]{8,}$/.test(encoded)) break;
    parts.pop();
  }
}

export function senderBrand(sender: string, email?: string): SenderBrand {
  const name = sender.trim().toLowerCase().replace(/^"([^"]+)"$/, '$1').replace(/\s+/g, ' ');
  const address = (email || (name.includes('@') ? name : '')).trim().toLowerCase();
  // Recent-arrival notifications may only carry a redacted display name.
  if (!address) return labels.get(name) ?? 'other';
  const match = senderParts(address);
  if (!match) return 'other';
  const [, local, host] = match;
  const relay = host === 'privaterelay.appleid.com';
  const at = local.lastIndexOf('_at_');
  if (relay && at < 0) return labels.get(name) ?? 'other';
  // Match whole domain labels. Personal Gmail, Outlook and iCloud accounts are not brands.
  const brand = (relay || host === 'icloud.com') && at > 0
    ? relayBrand(local.slice(at + 4)) : domainBrand(host);
  if (brand === 'anthropic' && labels.get(name) === 'claude') return 'claude';
  if (brand === 'google' && labels.get(name) === 'calendar') return 'calendar';
  return brand ?? 'other';
}
