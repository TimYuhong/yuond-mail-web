// node --test tests/console-release.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/console-release.mjs', import.meta.url));
function release(action, ...args) {
  const result = spawnSync(process.execPath, [cli, action, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw Error(result.stderr);
}

function build(root, version) {
  const source = join(root, version);
  mkdirSync(join(source, 'assets'), { recursive: true });
  writeFileSync(join(source, 'index.html'),
    '<link rel="stylesheet" href="./assets/shared.css"><script src="./assets/' + version + '.js"></script>');
  writeFileSync(join(source, 'assets', version + '.js'), 'import("./lazy-' + version + '.js")');
  writeFileSync(join(source, 'assets', 'lazy-' + version + '.js'), version);
  writeFileSync(join(source, 'assets', 'shared.css'), 'body{}');
  release('seal', source);
  return source;
}

test('staging, concurrent old tabs, interrupted upload and rollback', t => {
  const root = mkdtempSync(join(tmpdir(), 'yuond-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, 'web');
  const a = build(root, 'a');
  const b = build(root, 'b');
  const index = dir => readFileSync(join(dir, 'index.html'), 'utf8');
  const lazy = join(b, 'assets/lazy-b.js');
  release('publish', a, web);
  assert.throws(() => release('publish', b, b), /separate/);
  rmSync(lazy);
  assert.throws(() => release('publish', b, web), /incomplete/);
  writeFileSync(lazy, 'z');
  assert.throws(() => release('publish', b, web), /modified/);
  assert.equal(index(web), index(a));
  writeFileSync(lazy, 'b');
  release('stage', b, web);
  assert.equal(index(web), index(a));
  assert.equal(readFileSync(join(web, 'assets/lazy-b.js'), 'utf8'), 'b');
  release('publish', b, web);
  release('publish', b, web);
  assert.equal(index(web), index(b));
  assert.equal(readFileSync(join(web, 'assets/lazy-a.js'), 'utf8'), 'a');
  release('publish', a, web);
  assert.equal(index(web), index(a));
  assert.equal(readFileSync(join(web, 'assets/lazy-b.js'), 'utf8'), 'b');
  writeFileSync(join(b, 'assets/shared.css'), 'body{margin:0}');
  release('seal', b);
  assert.throws(() => release('publish', b, web), /Conflicting/);
  assert.equal(index(web), index(a));
  assert.equal(readFileSync(join(web, 'assets/shared.css'), 'utf8'), 'body{}');
});
