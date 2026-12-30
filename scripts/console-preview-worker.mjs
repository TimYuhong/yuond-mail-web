// Private, synthetic preview only. The real console still uses console-release.mjs.
// Build an immutable route map in the same Worker version as its HTML entry.
// Nothing is concatenated into the browser entry or preloaded for unused pages.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const mime = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// Self-contained so the same handler can run in a local test and on the edge.
export function previewRouter(html, assets) {
  return {
    fetch(request) {
      const path = new URL(request.url).pathname;
      const head = request.method === 'HEAD';
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      if (request.method !== 'GET' && !head) {
        return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
      }
      // The console uses hash routing. Only these two paths can return HTML.
      if (path === '/' || path === '/index.html') {
        headers['Content-Type'] = 'text/html; charset=utf-8';
        return new Response(head ? null : html, { headers });
      }
      if (!Object.hasOwn(assets, path)) return new Response(null, { status: 404, headers });
      const [type, data, encoded] = assets[path];
      headers['Content-Type'] = type;
      headers['Cache-Control'] = 'private, max-age=31536000, immutable, no-transform';
      if (head) return new Response(null, { headers });
      if (!encoded) return new Response(data, { headers });
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Response(bytes, { headers });
    },
  };
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function packPreview(directories, adapter) {
  if (!directories.length || !adapter.includes('Isolated data adapter') || /<\/script/i.test(adapter)) {
    throw Error('Expected a sealed build and an isolated preview adapter');
  }
  const assets = {}, seen = new Map();
  let entry;
  // The first build supplies the active entry. Keep prior sealed releases
  // available for lazy imports made by tabs opened before the switch.
  for (const dir of directories) {
    const release = JSON.parse(readFileSync(join(dir, 'console-release.json'), 'utf8'));
    const html = readFileSync(join(dir, 'index.html'));
    if (release.version !== 1 || digest(html) !== release.index) throw Error('Wrong entry digest');
    entry ??= html.toString();
    for (const [file, hash] of Object.entries(release.assets)) {
      const type = mime[extname(file)];
      if (!/^assets\/[\w.-]+$/.test(file) || !type) throw Error('Unexpected asset ' + file);
      const bytes = readFileSync(join(dir, file));
      if (digest(bytes) !== hash || (seen.has(file) && seen.get(file) !== hash)) {
        throw Error('Damaged or conflicting asset ' + file);
      }
      const encoded = /^(?:font|image)\//.test(type);
      const data = bytes.toString(encoded ? 'base64' : 'utf8');
      if (!encoded && (data.trimStart().startsWith('<') || !Buffer.from(data).equals(bytes))) {
        throw Error('Invalid text asset ' + file);
      }
      seen.set(file, hash);
      assets['/' + file] = [type, data, encoded];
    }
  }
  const tag = '<meta charset="UTF-8" />';
  if (!entry.includes(tag)) throw Error('Expected UTF-8 entry');
  const policy = `<meta http-equiv="Content-Security-Policy" content="connect-src 'self'; form-action 'none'">`;
  const html = '\uFEFF' + entry.replace(tag, () => tag + policy + '<script>' + adapter + '</script>');
  return `// Generated from sealed Yuond preview builds.\n${previewRouter}\nexport default previewRouter(\n${JSON.stringify(html)},\n${JSON.stringify(assets)}\n);\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, adapter, ...directories] = process.argv.slice(2);
  if (!directories.length) throw Error('Expected OUTPUT ADAPTER DIST [PREVIOUS_DIST ...]');
  writeFileSync(output, packPreview(directories, readFileSync(adapter, 'utf8')));
}
