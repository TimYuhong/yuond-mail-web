export type ParsedSender = {
  name: string;
  full: string;
  email: string;
};

function splitRecipients(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote = '';
  let escaped = false;
  let angleDepth = 0;

  for (const char of value) {
    if (quote) {
      current += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = '';
      }
      continue;
    }
    if (char === '"') {
      quote = char;
      current += char;
    } else if (char === '<') {
      angleDepth += 1;
      current += char;
    } else if (char === '>') {
      angleDepth = Math.max(0, angleDepth - 1);
      current += char;
    } else if (angleDepth === 0 && (char === ',' || char === ';')) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);

  return parts.map((part) => part.trim()).filter(Boolean);
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').trim();
  }
  return trimmed;
}

export function parseSender(raw: string): ParsedSender {
  const full = (raw ?? '').trim();
  if (!full) return { name: '', full: '', email: '' };

  // Multiple recipients (e.g. `Alice <a@b>, Bob <c@d>`) stay unparsed so the
  // original list remains visible instead of folding the prefix into one name.
  const recipients = splitRecipients(full);
  if (recipients.length !== 1) return { name: '', full, email: '' };

  const segment = recipients[0];
  const hasAngle = segment.includes('<') || segment.includes('>');
  if (hasAngle) {
    const angleBlocks = segment.match(/<[^<>]*>/g) ?? [];
    if (angleBlocks.length !== 1 || !segment.endsWith('>')) {
      return { name: '', full, email: '' };
    }
    const open = segment.indexOf('<');
    const close = segment.lastIndexOf('>');
    const email = segment.slice(open + 1, close).trim();
    if (!email || segment.indexOf('<', open + 1) !== -1) {
      return { name: '', full, email: '' };
    }
    const name = stripQuotes(segment.slice(0, open));
    return { name, full, email };
  }

  if (segment.includes('@') && !/\s/.test(segment)) {
    return { name: '', full, email: segment };
  }
  return { name: '', full, email: '' };
}
