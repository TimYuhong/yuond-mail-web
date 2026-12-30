import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { packPreview } from '../scripts/console-preview-worker.mjs';

const adapter = '// Isolated data adapter\nvoid 0;';
const sha = data => createHash('sha256').update(data).digest('hex');
function build(t, name, js = 'export default "邮件"') {
  const root = mkdtempSync(join(tmpdir(), 'console-preview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const html = '<meta charset="UTF-8" /><title>' + name + '</title>';
  const assets = {};
  mkdirSync(join(root, 'assets'));
  for (const [file, data] of Object.entries({
    ['assets/' + name + '.js']: js,
    'assets/site.css': 'body{color:red}',
    'assets/brand.webp': Buffer.from([0, 255, 128]),
  })) {
    assets[file] = sha(data);
    writeFileSync(join(root, file), data);
  }
  writeFileSync(join(root, 'index.html'), html);
  writeFileSync(join(root, 'console-release.json'), JSON.stringify({ version: 1, index: sha(html), assets }));
  return root;
}

test('only the preview entry returns HTML, including on first request and during a release', async t => {
  const script = packPreview([build(t, 'current'), build(t, 'prior')], adapter);
  const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(script).toString('base64'));
  const get = (path, method = 'GET') => worker.fetch(new Request('https://example.invalid/' + path, { method }));
  for (const file of ['current', 'prior']) {
    const response = get('assets/' + file + '.js?query=1');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
    assert.equal(await response.text(), 'export default "邮件"');
  }
  for (const path of ['', 'index.html']) {
    const response = get(path);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.match(await response.text(), /<title>current/);
  }
  for (const path of ['assets/missing.js', 'assets/missing.css', 'wrong/assets/current.js', 'login', '__proto__']) {
    const response = get(path);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '');
  }
  assert.equal(get('', 'POST').status, 405);
  assert.equal(await get('assets/current.js', 'HEAD').text(), '');
  assert.match(get('assets/site.css').headers.get('content-type'), /text\/css/);
  assert.deepEqual(new Uint8Array(await get('assets/brand.webp').arrayBuffer()), Uint8Array.of(0, 255, 128));
});

test('rejects HTML at JS URLs, damaged files and conflicting releases before serving', t => {
  const current = build(t, 'a');
  assert.throws(() => packPreview([build(t, 'bad', '\uFEFF  <!DOCTYPE html>')], adapter), /Invalid text asset/);
  assert.throws(() => packPreview([current, build(t, 'a', 'void 0')], adapter), /conflicting/);
  writeFileSync(join(current, 'assets/a.js'), 'incomplete');
  assert.throws(() => packPreview([current], adapter), /Damaged/);
});
