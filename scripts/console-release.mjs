// Node 22+, no package installation required on the static host.
// Run from outside the served directory. Only publish changes index.html.
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';

const [command, source, destination, ...rest] = process.argv.slice(2);
const probe = command === 'publish' && rest.length === 2 && rest[0] === '--verify-base';
if (!source || (rest.length && !probe) || !(command === 'seal' ? !destination : destination && ['stage', 'publish'].includes(command))) {
  throw Error('Usage: console-release.mjs seal DIST | stage DIST WEBROOT | publish DIST WEBROOT [--verify-base URL/]');
}

function read(file) {
  if (!lstatSync(file).isFile()) throw Error('Expected regular file: ' + file);
  const bytes = readFileSync(file);
  if (!bytes.length) throw Error('Empty file: ' + file);
  return bytes;
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Capture the actual bytes once. A subsequent upload cannot race our reads
// between checking the manifest and installing the files.
const dist = realpathSync(source);
const manifest = join(dist, 'console-release.json');
const assets = join(dist, 'assets');
if (!lstatSync(assets).isDirectory()) throw Error('Expected an assets directory');
const files = new Map();
for (const name of readdirSync(assets).sort()) {
  if (!/^[\w-][\w.-]*$/.test(name)) throw Error('Unexpected asset: ' + name);
  files.set('assets/' + name, read(join(assets, name)));
}
const html = read(join(dist, 'index.html'));
const entry = html.toString();
if (!entry.includes('src="./assets/') || !entry.includes('rel="stylesheet"')) throw Error('Invalid console entry');
for (const [, file] of entry.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)) {
  if (!files.has(file)) throw Error('Missing entry asset: ' + file);
}
const inventory = JSON.stringify({
  version: 1,
  index: digest(html),
  assets: Object.fromEntries(Array.from(files, ([name, bytes]) => [name, digest(bytes)])),
}, null, 2) + '\n';

// A locally regenerated inventory must never bless a fallback page, a
// partial upload or a mixture of chunks from different builds. Verify the
// exact snapshot being published against the hashes Vite put in the entry.
function verifyChunks() {
  const hashes = new Map(Array.from(entry.matchAll(/"([\w.-]+\.(?:css|js))":"([A-Za-z0-9+/]{43}=)"/g),
    ([, file, hash]) => ['assets/' + file, hash]));
  for (const file of hashes.keys()) {
    if (!files.has(file)) throw Error('Missing lazy asset: ' + file);
  }
  for (const [file, bytes] of files) {
    if (!/\.(?:js|css)$/.test(file)) continue;
    if (bytes.toString('utf8', 0, 512).trimStart().startsWith('<')) throw Error('HTML in asset: ' + file);
    if ((hashes.size || entry.includes('id="console-entry"')) &&
        hashes.get(file) !== createHash('sha256').update(bytes).digest('base64')) {
      throw Error('Entry integrity mismatch: ' + file);
    }
    if (file.endsWith('.js')) {
      for (const [, name] of bytes.toString().matchAll(/["'`]\.\/([\w.-]+\.(?:js|css))["'`]/g)) {
        if (!files.has('assets/' + name)) throw Error('Missing dependency of ' + file + ': ' + name);
      }
    }
  }
}

// Check the actual serving path before exposing the new entry. A disk
// check cannot detect an upstream SPA fallback or an out-of-date edge.
async function verifyServingPath(base) {
  const queue = [...files].filter(([file]) => /\.(?:js|css)$/.test(file)).values();
  const controller = new AbortController();
  async function check(file, bytes) {
    const response = await fetch(new URL(file, base), {
      redirect: 'manual', credentials: 'omit',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const expected = file.endsWith('.css') ? ['text/css'] : ['text/javascript', 'application/javascript'];
    if (response.status !== 200 || !expected.includes(mime)) {
      await response.body?.cancel();
      throw Error('Invalid asset response: ' + file + ' HTTP ' + response.status + ' ' + mime);
    }
    let offset = 0;
    for await (const chunk of response.body) {
      if (!bytes.subarray(offset, offset + chunk.length).equals(chunk)) throw Error('Wrong bytes: ' + file);
      offset += chunk.length;
    }
    if (offset !== bytes.length) throw Error('Truncated asset: ' + file);
  }
  try {
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (const [file, bytes] of queue) await check(file, bytes);
    }));
  } finally {
    controller.abort();
  }
}

// Same-directory rename for the entry. Never overwrite a hashed asset,
// including when a second publisher races us between checking and writing.
function install(file, bytes, replace) {
  const temp = join(dirname(file), '.' + randomUUID() + '.tmp');
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o644 });
  try {
    // Publication from a restricted build umask still has to be readable
    // by the Nginx worker. Never change modes of an existing destination.
    if (command !== 'seal') chmodSync(temp, 0o644);
    if (replace) renameSync(temp, file);
    else linkSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

if (command === 'seal') {
  verifyChunks();
  install(manifest, inventory, true);
} else {
  if (read(manifest).toString() !== inventory) throw Error('Release incomplete or modified after build');
  verifyChunks();
  const base = probe && URL.canParse(rest[1]) && new URL(rest[1]);
  if (probe && (!base || !(base.protocol === 'https:' || (base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname))) ||
      !base.pathname.endsWith('/') || base.username || base.password || base.search || base.hash)) {
    throw Error('Expected an HTTPS console base ending in / without credentials, query or fragment');
  }
  const target = resolve(destination);
  function checkTarget(dir) {
    if (dir === parse(dir).root || (dir + sep).startsWith(dist + sep) || (dist + sep).startsWith(dir + sep)) {
      throw Error('Use a separate static web root outside the build directory');
    }
  }
  checkTarget(target);
  const createdRoot = mkdirSync(target, { recursive: true });
  const root = realpathSync(target);
  checkTarget(root);
  const directory = join(root, 'assets');
  const createdAssets = mkdirSync(directory, { recursive: true });
  if (!lstatSync(directory).isDirectory()) throw Error('Expected a local assets directory');
  if (createdRoot) chmodSync(root, 0o755);
  if (createdAssets) chmodSync(directory, 0o755);
  for (const [name, bytes] of files) {
    const file = join(root, name);
    if (!existsSync(file)) install(file, bytes, false);
    if (!read(file).equals(bytes)) throw Error('Conflicting or damaged asset: ' + name);
  }
  if (base) await verifyServingPath(base);
  if (command === 'publish') install(join(root, 'index.html'), html, true);
}
console.log(command, digest(html).slice(0, 12), files.size, 'assets');
