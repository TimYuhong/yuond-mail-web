// Node 22+, no package installation required on the static host.
// Run from outside the served directory. Only publish changes index.html.
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';

const [command, source, destination, ...rest] = process.argv.slice(2);
if (!source || rest.length || !(command === 'seal' ? !destination : destination && ['stage', 'publish'].includes(command))) {
  throw Error('Usage: console-release.mjs seal DIST | stage DIST WEBROOT | publish DIST WEBROOT');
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

// Same-directory rename for the entry. Never overwrite a hashed asset,
// including when a second publisher races us between checking and writing.
function install(file, bytes, replace) {
  const temp = join(dirname(file), '.' + randomUUID() + '.tmp');
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o644 });
  try {
    if (replace) renameSync(temp, file);
    else linkSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

if (command === 'seal') {
  install(manifest, inventory, true);
} else {
  if (read(manifest).toString() !== inventory) throw Error('Release incomplete or modified after build');
  const target = resolve(destination);
  function checkTarget(dir) {
    if (dir === parse(dir).root || (dir + sep).startsWith(dist + sep) || (dist + sep).startsWith(dir + sep)) {
      throw Error('Use a separate static web root outside the build directory');
    }
  }
  checkTarget(target);
  mkdirSync(target, { recursive: true });
  const root = realpathSync(target);
  checkTarget(root);
  const directory = join(root, 'assets');
  mkdirSync(directory, { recursive: true });
  if (!lstatSync(directory).isDirectory()) throw Error('Expected a local assets directory');
  for (const [name, bytes] of files) {
    const file = join(root, name);
    if (!existsSync(file)) install(file, bytes, false);
    if (!read(file).equals(bytes)) throw Error('Conflicting or damaged asset: ' + name);
  }
  if (command === 'publish') install(join(root, 'index.html'), html, true);
}
console.log(command, digest(html).slice(0, 12), files.size, 'assets');
