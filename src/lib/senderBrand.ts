// Presentation hints only. Never use a mark as proof of identity.
export type SenderBrand = 'openai' | 'google' | 'microsoft' | 'apple' | 'telegram' | 'github'
  | 'anthropic' | 'claude' | 'meta' | 'facebook' | 'instagram'
  | 'opencode' | 'figma' | 'cloudflare' | 'notion' | 'calendar' | 'yuond' | 'other';

const domains = new Map<string, SenderBrand>([
  ['openai.com', 'openai'], ['chatgpt.com', 'openai'],
  ['anthropic.com', 'anthropic'], ['claude.ai', 'claude'], ['claude.com', 'claude'],
  ['meta.com', 'meta'], ['facebook.com', 'facebook'], ['facebookmail.com', 'facebook'],
  ['instagram.com', 'instagram'],
  ['google.com', 'google'], ['microsoft.com', 'microsoft'],
  ['apple.com', 'apple'], ['telegram.org', 'telegram'],
  ['github.com', 'github'], ['opencode.ai', 'opencode'], ['figma.com', 'figma'],
  ['cloudflare.com', 'cloudflare'], ['notion.so', 'notion'], ['notion.com', 'notion'],
]);

const labels = new Map<string, SenderBrand>([
  ['chatgpt', 'openai'], ['chatgpt team', 'openai'], ['openai platform', 'openai'],
  ['claude team', 'claude'], ['the claude team', 'claude'], ['claude by anthropic', 'claude'],
  ['anthropic team', 'anthropic'], ['meta accounts center', 'meta'],
  ['opencode console', 'opencode'], ['yuond', 'yuond'], ['yuond mail', 'yuond'],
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

// Decode only Apple relay local parts. The 14 + 8 suffix contains letters
// outside the hex alphabet. Strip both tokens before considering any domain.
function relayDomain(encoded: string) {
  const pair = /^([a-z0-9._-]+[._][a-z]{2,63})_[a-z0-9-]{14}_[a-z0-9]{8}$/.exec(encoded);
  const legacy = pair ?? /^([a-z0-9._-]+?[._](?:com|net|org|co|io|ai|cn|us|uk|jp|de|me|app|dev|xyz|cc|tech|cloud|so))(?:_(?:[a-z0-9-]+_)?[a-f0-9]{8,})?$/.exec(encoded);
  if (legacy) return legacy[1].replaceAll('_', '.');
  // A short suffix is ambiguous. Only match a built-in logo, never fetch it.
  const short = /^([a-z0-9._-]+)_[a-z0-9-]{1,7}$/.exec(encoded)?.[1].replaceAll('_', '.');
  return short && domainBrand(short) ? short : '';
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
    domain = relayDomain(local.slice(at + 4));
  }
  if (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return;
  if (domainBrand(domain) || /\.(?:test|example|invalid|local|internal|localhost|arpa)$/.test(domain)) return;
  if (/(^|\.)(?:(?:example|gmail|googlemail|icloud|me|mac|outlook|hotmail|live|msn|yahoo|protonmail|qq|foxmail|163|126|139|sina)\.com|example\.(net|org)|yeah\.net|proton\.me|pm\.me|privaterelay\.appleid\.com)$/.test(domain)) return;
  return domain;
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
    ? domainBrand(relayDomain(local.slice(at + 4))) : domainBrand(host);
  if (brand === 'anthropic' && labels.get(name) === 'claude') return 'claude';
  if (brand === 'google' && labels.get(name) === 'calendar') return 'calendar';
  return brand ?? 'other';
}
