// Render only the two checked-in examples. Never install or overwrite a
// running configuration. Keep TLS names and __ADMIN_PATH__ as placeholders.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function ownerTemplate(name) {
  if (!['console', 'links'].includes(name)) throw Error('Unknown host');
  const path = new URL('../mail-stack/nginx/' + name + '.conf.example', import.meta.url);
  const source = readFileSync(path, 'utf8');
  const short = name === 'links';
  if (source.match(/proxy_pass\s+http:\/\/backend_mail_viewer;/g)?.length !== (short ? 5 : 7))
    throw Error('Review changed viewer locations before rendering an owner configuration');
  // A public host never gets a catch-all proxy. Serve only allowlisted
  // reader paths and the hashed standalone assets. Never forward admin cookies.
  const assets = `    location ^~ /viewer-assets/ {
        access_log         off;
        proxy_pass         http://backend_icloud_api;
        proxy_http_version 1.1;
        proxy_set_header   Host $host;
        proxy_set_header   Cookie "";
        proxy_set_header   Connection "";
        proxy_intercept_errors off;
    }
`;
  const anchor = short ? '    # Block everything else' : '    # React TimYu';
  if (!source.includes(anchor)) throw Error('Missing reader asset location anchor');
  let result = source.replace(/upstream backend_mail_viewer \{[^}]*\}\s*/u, '')
    .replaceAll('http://backend_mail_viewer;', 'http://backend_icloud_api;')
    .replaceAll('location ^~ /api/v1/view {', 'location ~ "^/api/v1/view(/|$)" {')
    .replace(anchor, assets + '\n' + anchor);
  if (short) {
    result = result.replaceAll('proxy_set_header   Connection "";',
      'proxy_set_header   Connection "";\n        proxy_set_header   Authorization "";')
      .replaceAll('proxy_set_header   X-Real-IP', 'proxy_set_header   Cookie "";\n        proxy_set_header   X-Real-IP');
  } else {
    // The admin host is the fallback when PUBLIC_SHORT_ORIGIN is omitted.
    const links = ownerTemplate('links');
    const segment = links.slice(links.indexOf('    # Short-code SSE stream'),
      links.indexOf('    location = /api/v1/view/events'));
    if (!segment.includes('proxy_buffering    off;')) throw Error('Missing short SSE location');
    result = result.replace(anchor, segment + anchor);
  }
  if (result.includes('backend_mail_viewer')) throw Error('Unexpected Python upstream');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw Error('Provide a new output directory');
  const files = ['console', 'links'].map(name => [name, ownerTemplate(name)]);
  mkdirSync(process.argv[2], { mode: 0o700 });
  for (const [name, content] of files)
    writeFileSync(join(process.argv[2], name + '.conf.example'), content, { flag: 'wx' });
}
