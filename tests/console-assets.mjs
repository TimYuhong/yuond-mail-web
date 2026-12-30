// After npm run build. Sum initial JS and CSS, including preloads, so a new
// entry dependency cannot hide a regression by simply moving out of index.js.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const dist = process.argv[2] ?? 'dist';
const html = readFileSync(join(dist, 'index.html'), 'utf8');
// Some clients select a legacy encoding if an inline preview script pushes
// the charset declaration beyond the first 1024 bytes.
assert.match(Buffer.from(html).subarray(0, 1024).toString(), /<meta\s+charset=["']utf-8["']\s*\/?>/i);
assert.ok(!html.includes('\uFFFD'), 'Invalid UTF-8 in the console entry');
const names = new Set(Array.from(html.matchAll(/(?:href|src)="\.\/(assets\/[^"]+\.(?:js|css))"/g), m => m[1]));
const entry = Array.from(names, file => {
  const data = readFileSync(join(dist, file));
  return { file, bytes: data.length, gzip: gzipSync(data).length };
});
const assets = new Set(readdirSync(join(dist, 'assets'), { withFileTypes: true })
  .filter(file => file.isFile()).map(file => file.name));
const scripts = [...assets].filter(name => name.endsWith('.js'));
// Vite emits sibling paths in imports and in __vite__mapDeps preload arrays.
for (const script of scripts) {
  const source = readFileSync(join(dist, 'assets', script), 'utf8');
  for (const [, name] of source.matchAll(/["'`]\.\/([\w.-]+\.(?:js|css))["'`]/g)) {
    assert.ok(assets.has(name), `${script} references missing asset ./${name}`);
  }
}
// Current entry, not retained files from an earlier release. Verify every
// declared integrity value against the final output (after all Vite hooks).
const digestTags = [...html.matchAll(/"([\w.-]+\.(?:css|js))":"([A-Za-z0-9+/]{43}=)"/g)];
assert.ok(digestTags.length > entry.length && html.includes('id="console-entry"'));
const sealed = new Set(digestTags.map(([, file]) => file));
for (const [, file, hash] of digestTags) {
  const contents = readFileSync(join(dist, 'assets', file));
  assert.equal(createHash('sha256').update(contents).digest('base64'), hash, 'Integrity mismatch for ' + file);
  if (file.endsWith('.js')) {
    for (const [, name] of contents.toString().matchAll(/["'`]\.\/([\w.-]+\.(?:js|css))["'`]/g)) {
      assert.ok(sealed.has(name), file + ' imports unverified asset ' + name);
    }
  }
}
for (const { file } of entry) assert.ok(sealed.has(file.slice(7)), 'Missing integrity for ' + file);
// An optional preview adapter may reset its sandbox after explicit logout.
const boot = html.slice(html.indexOf('<template id="console-entry">'));
assert.ok(boot.includes('window.__yuondPreload') && !boot.includes('location.reload('),
  'Boot must load the verified entry without reloading the document');
const largest = Math.max(...scripts.map(name => statSync(join(dist, 'assets', name)).size));
const gzip = entry.reduce((sum, file) => sum + file.gzip, 0);
console.table(entry);
console.log({ gzip, largest });
assert.ok(entry.some(item => item.file.endsWith('.js')) && entry.some(item => item.file.endsWith('.css')));
assert.ok(gzip <= 290000, 'Initial HTML-referenced JS and CSS exceed 290 kB gzip');
assert.ok(largest <= 500000, 'A JS asset exceeds 500 kB');
assert.ok(![...names].some(name => /LoginPage|EChartCard|InboxDrawer/.test(name)));
