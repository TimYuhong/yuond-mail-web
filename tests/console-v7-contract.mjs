// Offline migration gate. The Markdown table is the reviewed contract, not
// output generated from the same FastAPI instance that we are testing.
import { ownerTemplate } from '../scripts/console-viewer-owner.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { allMail, historyQuery, parseHistory } from '../src/lib/inboxHistory.ts';

const admin = '/console-test/admin';
const api = admin + '/api/v1';
const box = api + '/mail-box';
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const deps = {
  local: [], entry: [], token: ['require_alias_token'], short: ['require_short_code'],
  admin: ['require_admin'], strict: ['require_admin_write'], csrf: ['require_admin_write_csrf'],
};
const rows = [...read('docs/console-v7-contract.md').matchAll(
  /^\| (GET|POST|DELETE|PUT|PATCH) \| (\S+) \| (\w+) \| (\S+) \| .+ \|$/gm
)].map(([, method, name, auth, effect]) => {
  const path = name.replace(/^M\//, box + '/').replace(/^A\//, api + '/');
  const sample = path.replace('{code}', 'ABCD1234').replace('{action}', 'rotate-key')
    .replace('{filename}', 'test.js').replace(/\{\w+\}/g, '7');
  return { method, path, sample, auth, effect };
});
const anonymous = rows.filter(r => r.auth !== 'local');
const filters = [
  allMail,
  { scope: 'vault', state: 'unread', accountId: 11, q: ' 中文 100%_! ' },
  { scope: 'external', state: 'read', accountId: 11, q: '' },
  { ...allMail, accountId: 12 },
];

test('54 routes, FastAPI dependencies, anonymous responses and side-effect classifications', () => {
  assert.equal(rows.length, 54);
  assert.equal(new Set(rows.map(r => r.method + ' ' + r.path)).size, 54);
  for (const r of rows) {
    assert.ok(Object.hasOwn(deps, r.auth), r.path);
    if (r.method !== 'GET') {
      assert.ok(['strict', 'csrf'].includes(r.auth), r.path);
      assert.ok(['写入', '删除', '外部写入'].includes(r.effect), r.path);
    }
  }
  assert.deepEqual(rows.filter(r => r.method === 'GET' && r.effect.includes('写入')).map(r => r.path).sort(),
    ['/messages/{msg_id}', '/messages/{msg_id}/html', '/vault', '/view-link'].map(p => box + p));

  const result = JSON.parse(execFileSync(process.env.PYTHON || 'python3', ['-B', 'console-v7-contract.py'], {
    cwd: import.meta.dirname, timeout: 20_000, encoding: 'utf8',
    env: { PATH: process.env.PATH, PYTHONPATH: process.env.PYTHONPATH, ADMIN_PREFIX: admin, PYTHONUTF8: '1' },
    input: JSON.stringify({
      paths: anonymous.map(r => [r.method, r.sample + (r.auth === 'token' ? '?token=invalid' : '')]),
      queries: filters.map(f => historyQuery(f, null, 2)),
    }),
  }));
  assert.deepEqual(result.routes.sort(), rows.map(r => [r.method, r.path, deps[r.auth]]).sort());
  for (const [i, r] of anonymous.entries()) {
    assert.equal(result.anonymous[i], r.auth === 'entry' ? 200 : 401, r.method + ' ' + r.path);
  }

  // Feed FastAPI responses from the SQLite restore into the actual React parser.
  const pages = filters.map((f, i) => parseHistory(result.pages[i], f, 2));
  assert.deepEqual(pages.map(p => p.items.map(m => [m.id, m.alias_id, m.unread])),
    [[[7, 2, true], [7, 1, false]], [[7, 2, true]], [[7, 1, false]], []]);
  assert.equal(pages[0].items[0].archived_ns, '1800000000123456789');
  assert.equal(pages[1].items[0].subject, '中文 100%_!');
  assert.match(pages[0].first_cursor, /^i/);
  assert.match(pages[0].next_cursor, /^n/);
});

function locations(file, start, end) {
  const template = file.startsWith('owner-') ? ownerTemplate(file.slice(6)) : read('mail-stack/nginx/' + file);
  const from = start ? template.indexOf(start) : 0;
  const to = end ? template.indexOf(end, from) : template.length;
  assert.ok(from >= 0 && to > from, file);
  // Let real Nginx resolve exact, prefix and regex locations. No real proxy
  // targets, installed configuration, TLS keys or public listeners.
  const config = template.slice(from, to).replaceAll('__ADMIN_PATH__', 'console-test')
    .replace('proxy_pass         http://$viewer_backend;', 'return 200 "$viewer_backend";')
    .replace(/proxy_pass\s+http:\/\/backend_(mail_viewer|icloud_api);/g, 'return 200 "$1";');
  assert.doesNotMatch(config, /^\s*(?:proxy_pass|include|listen)\s/m);
  return config;
}

test('Nginx resolves default, opt-in and public hosts independently', {
  skip: !process.env.NGINX_BIN && 'Set NGINX_BIN to exercise Nginx locations',
}, async () => {
  const standard = locations('console.conf.example', '# Public client SSE', '# React TimYu');
  const extra = locations('inbox-go.location.example');
  const pilot = locations('viewer-go.location.example');
  const reads = new Set(['messages', 'messages/7', 'messages/7/html',
    'recent-arrivals', 'arrival-trend', 'unread'].map(part => box + '/' + part));
  const links = locations('links.conf.example', '# Root paste/code entry page', '    add_header Strict-Transport');
  const owner = locations('owner-console', '# Public client SSE', '# React TimYu');
  const publicOwner = locations('owner-links', '# Root paste/code entry page', '    add_header Strict-Transport');
  const loopback = '127.0.0.1';
  const probe = createServer().listen(0, loopback);
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  const server = (host, body) => 'server { listen ' + loopback + ':' + port + '; server_name ' + host + ';\n' + body + '\n}';
  const config = [
    'daemon off; master_process off; error_log stderr crit; pid test.pid; events {}',
    'http { access_log off; client_body_temp_path client_temp; proxy_temp_path proxy_temp;',
    'fastcgi_temp_path fastcgi_temp; uwsgi_temp_path uwsgi_temp; scgi_temp_path scgi_temp;',
    server('owner.test', owner), server('public-owner.test', publicOwner),
    server('viewer.test', pilot), server('default.test', standard), server('go.test', standard + '\n' + extra), server('links.test', links), '}',
  ].join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'yuond-v7-'));
  writeFileSync(join(dir, 'test.conf'), config);
  const child = spawn(process.env.NGINX_BIN, ['-e', 'stderr', '-p', dir + '/', '-c', 'test.conf'], { stdio: 'inherit' });
  const finished = new Promise(resolve => child.once('close', resolve));
  async function check(host, path, expected, method = 'GET') {
    const req = request({ host: loopback, port, method, path, headers: { host }, agent: false });
    req.setTimeout(2000, () => req.destroy(new Error('Nginx test timeout')));
    const reply = once(req, 'response');
    req.end();
    const [res] = await reply;
    let body = '';
    for await (const chunk of res) body += chunk;
    assert.equal(res.statusCode === 200 ? body : res.statusCode, expected, host + ' ' + method + ' ' + path);
  }
  try {
    await once(child, 'spawn');
    for (let i = 0; ; i++) {
      try {
        await check('links.test', '/', 'mail_viewer');
        break;
      } catch (error) {
        if (error.code !== 'ECONNREFUSED' || child.exitCode !== null || i === 100) throw error;
        await sleep(25);
      }
    }
    for (const r of anonymous) {
      const isAdmin = r.path.startsWith(api);
      if (r.path.startsWith(box + '/')) {
        const target = r.method === 'GET' && reads.has(r.sample) ? 'backend_icloud_api' : 'backend_mail_viewer';
        await check('viewer.test', r.sample, target, r.method);
      }
      if (isAdmin || r.path.startsWith('/api/v1/view')) {
        await check('default.test', r.sample, 'mail_viewer', r.method);
        await check('go.test', r.sample, r.path === box + '/inbox' ? 'icloud_api' : 'mail_viewer', r.method);
      }
      await check('links.test', r.sample, isAdmin ? 404 : 'mail_viewer', r.method);
      await check('public-owner.test', r.sample, isAdmin ? 404 : 'icloud_api', r.method);
      if (r.path !== '/') await check('owner.test', r.sample, 'icloud_api', r.method);
    }
    for (const host of ['owner.test', 'public-owner.test'])
      await check(host, '/viewer-assets/reader-abcdef12.js', 'icloud_api');
    for (const path of ['/api/v1/viewer', '/api/v1/otp', '/healthz', api + '/auth/login']) {
      await check('public-owner.test', path, 404);
    }
    for (const path of reads) {
      await check('viewer.test', path + '?preview=1', 'backend_icloud_api');
      for (const verb of ['DELETE', 'POST', 'PATCH', 'PUT']) {
        await check('viewer.test', path, 'backend_mail_viewer', verb);
      }
      await check('viewer.test', path + '/other', 'backend_mail_viewer');
    }
    for (const host of ['default.test', 'go.test']) {
      await check(host, box + '/inbox?limit=30', host === 'go.test' ? 'icloud_api' : 'mail_viewer');
      await check(host, box + '/inbox/other', 'mail_viewer');
      await check(host, api + '/aliases/7/rotate-credentials', 'mail_viewer', 'POST');
      for (const path of [api + '/accounts', api + '/auth/session', '/api/v1/otp']) {
        await check(host, path, 'icloud_api');
        await check('links.test', path, 404);
      }
    }
  } finally {
    child.kill();
    try { await finished; } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
