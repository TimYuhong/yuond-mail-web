// node --test tests/console-release.test.mjs
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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

test('resealing cannot bless a missing, HTML or mixed-version lazy chunk', t => {
  const root = mkdtempSync(join(tmpdir(), 'yuond-integrity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = build(root, 'v1');
  const html = join(dist, 'index.html');
  const lazy = join(dist, 'assets/lazy-v1.js');
  const hash = name => createHash('sha256').update(readFileSync(join(dist, 'assets', name))).digest('base64');
  const hashes = Object.fromEntries(['v1.js', 'lazy-v1.js', 'shared.css'].map(name => [name, hash(name)]));
  writeFileSync(html, readFileSync(html, 'utf8') + '<script>const hashes=' + JSON.stringify(hashes) + '</script>');
  release('seal', dist);
  const manifest = readFileSync(join(dist, 'console-release.json'));
  rmSync(lazy);
  assert.throws(() => release('seal', dist), /Missing lazy asset/);
  writeFileSync(lazy, '\uFEFF  <!doctype html><title>Console</title>');
  assert.throws(() => release('seal', dist), /HTML in asset/);
  writeFileSync(lazy, 'v2');
  assert.throws(() => release('seal', dist), /Entry integrity mismatch/);
  assert.deepEqual(readFileSync(join(dist, 'console-release.json')), manifest);
});

test('HTTP gate rejects HTML fallback, redirects, 404 and stale bytes before switching the entry', async t => {
  const root = mkdtempSync(join(tmpdir(), 'yuond-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = join(root, 'web');
  const a = build(root, 'a');
  const b = build(root, 'b');
  const index = dir => readFileSync(join(dir, 'index.html'), 'utf8');
  release('publish', a, web);
  const requests = [];
  let failure;
  const server = createServer((req, res) => {
    requests.push(req.url);
    const path = /^\/admin\/(assets\/(?:b\.js|lazy-b\.js|shared\.css))$/.exec(req.url)?.[1];
    if (!path) return res.writeHead(404).end();
    if (failure && path === 'assets/lazy-b.js') {
      const [status, type, body] = failure;
      return res.writeHead(status, { 'Content-Type': type, Location: '/unexpected' }).end(body);
    }
    res.writeHead(200, { 'Content-Type': path.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/css' });
    res.end(readFileSync(join(web, path)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/admin/';
  const publish = () => promisify(execFile)(process.execPath, [cli, 'publish', b, web, '--verify-base', base]);
  for (failure of [
    [200, 'text/html', index(a)], [200, 'application/javascript', index(a)],
    [302, 'text/plain', 'moved'], [404, 'text/plain', 'missing'], [200, 'text/javascript', ''],
  ]) {
    requests.length = 0;
    await assert.rejects(publish(), /Invalid asset response|Wrong bytes|Truncated asset/);
    assert.equal(index(web), index(a));
    assert.equal(requests.filter(path => path === '/admin/assets/lazy-b.js').length, 1);
    assert.ok(!requests.includes('/unexpected'));
  }
  failure = null;
  requests.length = 0;
  await publish();
  assert.deepEqual(requests.sort(), ['/admin/assets/b.js', '/admin/assets/lazy-b.js', '/admin/assets/shared.css']);
  assert.equal(index(web), index(b));
});

test('public files stay readable under restrictive publisher umasks', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'yuond-mode-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = build(root, 'live');
  const original = process.umask();
  try {
    for (const mask of [0o077, 0o027, 0o022]) {
      process.umask(mask);
      const web = join(root, String(mask));
      release('publish', source, web);
      for (const dir of ['', 'assets']) assert.equal(statSync(join(web, dir)).mode & 0o777, 0o755);
      for (const file of ['index.html', 'assets/live.js', 'assets/lazy-live.js', 'assets/shared.css'])
        assert.equal(statSync(join(web, file)).mode & 0o777, 0o644);
    }
  } finally {
    process.umask(original);
  }
});
