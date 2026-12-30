// node tests/console-asset-recovery.mjs [dist] → serve the printed directory
// on a fresh loopback origin. Open index.html, optionally with ?case=css.
// Each case boots exactly one production document. No timers or storage guards reload it.
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.argv[2] ?? 'dist';
const html = readFileSync(join(source, 'index.html'), 'utf8');
const charset = '<meta charset="UTF-8" />';
const assets = join(source, 'assets');
const page = readdirSync(assets).find(name => /^InboxPage-[\w-]+\.js$/.test(name));
const login = readdirSync(assets).find(name => /^LoginPage-[\w-]+\.js$/.test(name));
const runtime = readdirSync(assets).find(name => /^ui-runtime-[\w-]+\.js$/.test(name));
if (!page || !login || !runtime || !html.includes(charset) || !html.includes('src="./assets/index-')) {
  throw Error('Expected a Vite production build with a lazy inbox route');
}
const out = mkdtempSync(join(tmpdir(), 'yuond-recovery-'));
cpSync(assets, join(out, 'assets'), { recursive: true });
const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; form-action 'none'">`;
writeFileSync(join(out, 'assets/wrong.html'), '<!doctype html><title>Wrong response</title>');
writeFileSync(join(out, 'assets/truncated.js'), 'export const partial = ');
writeFileSync(join(out, 'case.html'), html.replace(charset, `${charset}
  ${policy}
  <script>(${bootstrap.toString()})(${JSON.stringify(page)}, ${JSON.stringify(runtime)}, ${JSON.stringify(login)});</script>`));
writeFileSync(join(out, 'business.js'), `export function InboxPage() {
  parent.probe.rendered = true;
  throw new Error('Synthetic rendering error');
}`);
writeFileSync(join(out, 'index.html'), `<!doctype html>${charset}${policy}
  <body><pre></pre><script>(${run.toString()})();</script></body>`);
console.log(out);

function bootstrap(chunk, runtime, login) {
  const probe = parent.probe;
  if (!probe || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) {
    throw Error('Open the runner on loopback');
  }
  const { scenario } = probe;
  probe.boots.push(location.href);
  window.addEventListener('vite:preloadError', event => {
    probe.failures.push(String(event.payload?.message ?? event.payload));
  });
  if (scenario === 'business') {
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports: { ['./assets/' + chunk]: './business.js' } });
    document.head.appendChild(map);
  }

  // Keep real network requests, integrity checks and the browser module map.
  // Introduce a bad response only before the first load (both attempts for
  // persistent cases). Check a digest failure on the unchanged URL as well.
  function inspect(link) {
    if (!(link instanceof HTMLLinkElement)) return;
    const name = new URL(link.href).pathname.split('/').pop();
    const target = {
      entry: name === runtime, 'entry-persistent': name === runtime,
      'entry-css': /^index-.*\.css$/.test(name), login: name === login,
      js: name === chunk, shared: /^mail-styles-.*\.css$/.test(name),
      child: /^MailCode-.*\.js$/.test(name), css: /^mail-styles-.*\.css$/.test(name),
      persistent: name === chunk, digest: name === chunk, offline: name === chunk,
      html: name === chunk, 'entry-html': name === runtime, 'css-html': /^mail-styles-.*\.css$/.test(name),
      truncated: name === chunk,
    }[scenario];
    if (!target) return;
    probe.attempts++;
    const persistent = scenario.includes('persistent');
    if (probe.attempts > (persistent ? 2 : 1)) return;
    if (scenario === 'shared') {
      const url = link.href;
      // A second consumer arrives during a failed speculative preload.
      queueMicrotask(() => {
        probe.second = window.__yuondPreload(async () => {
          const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
          return links.filter(el => el.href.split('?')[0] === url && el.sheet).length;
        }, [url]);
      });
    }
    link.addEventListener('error', () => {
      probe.assetErrors++;
      const timing = performance.getEntriesByName(link.href).at(-1);
      if (timing) probe.status = timing.responseStatus;
    }, { once: true });
    if (scenario === 'digest') link.integrity = 'sha256-' + 'A'.repeat(43) + '=';
    else if (scenario.endsWith('html')) link.href = './assets/wrong.html';
    else if (scenario === 'truncated') link.href = './assets/truncated.js';
    else link.href = './assets/missing.' + (name.endsWith('.css') ? 'css' : 'js');
  }
  if (scenario === 'offline') Object.defineProperty(navigator, 'onLine', {
    get: () => probe.online,
  });
  const append = document.head.appendChild;
  document.head.appendChild = function (node) {
    inspect(node);
    return append.call(this, node);
  };
  const replace = HTMLLinkElement.prototype.replaceWith;
  HTMLLinkElement.prototype.replaceWith = function (node) {
    inspect(node);
    return replace.call(this, node);
  };

  const nativeFetch = window.fetch.bind(window);
  window.EventSource = class extends EventTarget { close() {} };
  window.fetch = async (input, options) => {
    const url = new URL(input.url ?? input, location.href);
    const method = options?.method ?? input.method ?? 'GET';
    if (url.origin !== location.origin || (method !== 'GET' && !(method === 'HEAD' && url.pathname.startsWith('/assets/')))) {
      throw Error('Read-only loopback test');
    }
    if (url.pathname.includes('/assets/')) return nativeFetch(input, options);
    switch (url.pathname.split('/').pop()) {
      case 'session':
        if (scenario === 'login') return new Response(null, { status: 401 });
        return Response.json({ data: { admin: { id: 1, username: '模拟' },
        csrf_token: 'fixture', expires_at: new Date(Date.now() + 3600000).toISOString() } });
      case 'accounts': return Response.json({ data: { items: [],
        pagination: { limit: 30, offset: 0, total: 0, has_more: false } } });
      case 'inbox':
        probe.queries++;
        if (scenario === 'api') return new Response(null, { status: 503 });
        return Response.json({ items: [], first_cursor: null, next_cursor: null });
      case 'unread': return Response.json({ summary: {} });
      case 'vault': return Response.json({ items: [], total_vault_count: 0, account_counts: {} });
      case 'recent-arrivals': return Response.json({ server_ms: Date.now(), items: [], more: false });
      case 'clock': return Response.json({ server_ms: Date.now() });
      default: return new Response(null, { status: 404 });
    }
  };
}

function run() {
  const scenarios = ['clean', 'entry', 'entry-persistent', 'entry-css', 'login', 'js', 'html', 'entry-html', 'css-html',
    'truncated', 'digest', 'child', 'css', 'shared', 'persistent', 'offline', 'business', 'api'];
  const single = new URLSearchParams(location.search).get('case');
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const log = document.querySelector('pre');
  const assert = (ok, message) => { if (!ok) throw Error(message); };

  async function exercise(scenario) {
    const frame = document.createElement('iframe');
    frame.width = 1024;
    frame.height = 660;
    frame.src = './case.html?case=' + scenario + '&v=42#/inbox?source=fixture';
    const wrongHtml = scenario.endsWith('html');
    const manual = wrongHtml || scenario.includes('persistent') || scenario === 'offline';
    const expected = ['clean', 'business', 'api'].includes(scenario) ? 0 : scenario.includes('persistent') ? 2 : 1;
    const probe = window.probe = { scenario, boots: [], failures: [], rendered: false, queries: 0,
      assetErrors: 0, attempts: 0, online: false };
    const started = Date.now();
    document.body.append(frame);
    try {
      while (true) {
        assert(probe.boots.length <= 1, 'Unexpected reload');
        const doc = frame.contentDocument;
        const list = doc?.querySelector('#inbox-history');
        const retry = Array.from(doc?.querySelectorAll('#root button') ?? []).find(b => !b.hidden && /重试/.test(b.textContent));
        if (probe.boots.length === 1) {
          if (scenario === 'api' && probe.queries && list && retry) break;
          if (scenario === 'business' && probe.rendered && retry) break;
          if (manual && retry && !probe.online) {
            if (wrongHtml) {
              assert(doc.body.innerText.includes('静态资源地址返回了网页'), 'Missing HTML fallback diagnosis');
              await delay(350); // Past the ordinary transient network recovery window.
              assert(!probe.queries && !probe.rendered, 'Route ran before manual recovery');
            }
            assert(probe.attempts === expected, 'Unexpected automatic retry count');
            probe.online = true;
            retry.click();
          }
          if (scenario === 'login' && doc?.querySelector('form.ym-form')) break;
          if (probe.queries && list?.textContent.includes('暂无邮件')) {
            assert(frame.contentWindow.getComputedStyle(doc.querySelector('.history-workspace')).display === 'grid',
              'Reader stylesheet missing');
            break;
          }
        }
        assert(Date.now() - started < 14000, 'Timeout, attempts ' + probe.attempts + ' ' + doc?.body?.innerText.slice(-90));
        await delay(40);
      }
      assert(probe.boots.length === 1 && probe.boots[0] === frame.src && frame.contentWindow.location.href === frame.src,
        'Reload or navigation');
      if (wrongHtml) assert(probe.online, 'HTML response recovered without explicit action');
      assert(probe.assetErrors === expected && probe.attempts === (expected ? expected + 1 : 0), 'Asset attempts');
      assert(probe.failures.length === (manual ? 1 : 0), 'Misclassified application error');
      if ((wrongHtml || ['truncated', 'digest'].includes(scenario)) && probe.status != null) {
        assert(probe.status === 200, 'Expected a broken HTTP 200, got ' + probe.status);
      }
      if (scenario === 'shared') assert(await probe.second === 1, 'Shared CSS missing or duplicated');
      if (scenario === 'clean') {
        const entries = frame.contentWindow.performance.getEntriesByType('resource')
          .filter(e => /\/assets\/.*\.(js|css)$/.test(e.name));
        assert(entries.length > 4 && !entries.some(e => /LoginPage|AliasesPage|EChartCard/.test(e.name)), 'Unexpected eager route');
        assert(entries.length === new Set(entries.map(e => e.name)).size, 'Duplicate fetch');
      }
      log.textContent += scenario + ': ' + probe.assetErrors + ' failures, 0 reloads\n';
    } catch (error) {
      throw Error(scenario + ' ' + error.message + ' · ' + probe.failures.join(' / '));
    } finally {
      frame.remove();
      delete window.probe;
    }
  }

  (async () => {
    assert(['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname), 'Use a loopback origin');
    assert(!single || scenarios.includes(single), 'Unknown scenario');
    const cases = single ? [single] : scenarios;
    for (const scenario of cases) await exercise(scenario);
    return 'PASS asset recovery ' + cases.join(' / ');
  })().catch(error => 'FAIL ' + log.textContent + error.message)
    .then(result => {
      const output = document.createElement('output');
      output.textContent = result;
      document.body.append(output);
    });
}
