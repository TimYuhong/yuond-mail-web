// node tests/console-asset-recovery.mjs [dist] → serve the printed directory
// on a fresh loopback origin. Open index.html, optionally with ?case=css.
// One frame at a time so reloads use the actual tab's sessionStorage guard.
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
// On the first attempt only, break the actual entry stylesheet before React.
const shell = html.replace(/<link rel="stylesheet"[^>]+>/, tag =>
  `<script>document.write(parent.probe.scenario === 'entry-css' && parent.probe.boots.length === 1
    ? ${JSON.stringify(tag.replace(/href="[^"]+"/, 'href="./assets/shell-missing.css"'))}
    : ${JSON.stringify(tag)})</script>`);
writeFileSync(join(out, 'case.html'), shell.replace(charset, `${charset}
  ${policy}
  <script>(${bootstrap.toString()})(${JSON.stringify('./assets/' + page)}, ${JSON.stringify('./assets/' + runtime)}, ${JSON.stringify('./assets/' + login)});</script>`));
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
  probe.boots.push({ url: location.href, guard: sessionStorage.getItem(probe.key) });
  const first = probe.boots.length === 1;
  if (probe.boots.length > 2) return;
  window.addEventListener('vite:preloadError', event => {
    probe.failures.push(String(event.payload?.message ?? event.payload));
  });

  // Do not fake import() rejection or the preload event. The browser must
  // actually fetch a missing module, or a valid module whose render throws.
  if ((scenario === 'entry' && first) || scenario === 'entry-persistent') {
    // Break a static import before React or the route boundary can start.
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports: { [runtime]: './assets/runtime-missing.js' } });
    document.head.appendChild(map);
  }
  if (scenario === 'login' && first) chunk = login;
  if ((['js', 'login'].includes(scenario) && first) || scenario === 'persistent' || scenario === 'business') {
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports: {
      [chunk]: scenario === 'business' ? './business.js' : './assets/InboxPage-missing.js',
    } });
    document.head.appendChild(map);
  }
  if (scenario === 'css' && first) {
    // Only redirect a dynamic stylesheet. Leave the HTML shell untouched.
    const append = document.head.appendChild;
    document.head.appendChild = function (node) {
      if (node.rel === 'stylesheet' && node.href.includes('/assets/')) {
        delete this.appendChild;
        node.addEventListener('error', () => { probe.cssFailed = true; }, { once: true });
        node.href = './assets/InboxPage-missing.css';
      }
      return append.call(this, node);
    };
  }

  const nativeFetch = window.fetch.bind(window);
  window.EventSource = class extends EventTarget { close() {} };
  window.fetch = async (input, options) => {
    const url = new URL(input.url ?? input, location.href);
    if (url.origin !== location.origin || (options?.method ?? input.method ?? 'GET') !== 'GET') {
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
  const scenarios = ['entry', 'entry-persistent', 'entry-css', 'login', 'js', 'css', 'persistent', 'business', 'api'];
  const single = new URLSearchParams(location.search).get('case');
  const key = 'yuond:route-recovery';
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const log = document.querySelector('pre');
  const assert = (ok, message) => { if (!ok) throw Error(message); };

  async function exercise(scenario) {
    const frame = document.createElement('iframe');
    frame.width = 1024;
    frame.height = 660;
    frame.src = './case.html?case=' + scenario + '&v=42#/inbox?source=fixture';
    const expected = ['business', 'api'].includes(scenario) ? 1 : 2;
    const probe = window.probe = { scenario, key, boots: [], failures: [], rendered: false, queries: 0 };
    sessionStorage.removeItem(key);
    const started = Date.now();
    document.body.append(frame);
    try {
      while (true) {
        assert(probe.boots.length <= expected, 'Unexpected reload');
        const doc = frame.contentDocument;
        const list = doc?.querySelector('#inbox-history');
        const retry = Array.from(doc?.querySelectorAll('#root button') ?? []).some(b => /重试/.test(b.textContent));
        if (probe.boots.length === expected) {
          if (scenario === 'api' && probe.queries && list && retry) break;
          if (scenario === 'business' && probe.rendered && retry) break;
          if (scenario === 'persistent' && retry && probe.failures.length >= 2) break;
          if (scenario === 'entry-persistent' && doc?.querySelector('#console-boot a') &&
              doc.querySelector('#console-boot').textContent.includes('未能启动')) break;
          if (scenario === 'login' && doc?.querySelector('form.ym-form')) break;
          if (['entry', 'entry-css', 'js', 'css'].includes(scenario) && probe.queries && list?.textContent.includes('暂无邮件')) {
            assert(frame.contentWindow.getComputedStyle(doc.querySelector('.history-workspace')).display === 'grid',
              'Reader stylesheet missing');
            break;
          }
        }
        assert(Date.now() - started < 12000, 'Timeout after ' + probe.boots.length + ' loads');
        await delay(40);
      }
      await delay(550);
      assert(probe.boots.length === expected, 'Reload loop');
      assert(probe.boots.every(boot => boot.url === frame.src) && frame.contentWindow.location.href === frame.src,
        'Query or hash changed');
      if (expected === 2) {
        assert(+probe.boots[1].guard >= started, 'Missing reload guard');
        // Vite reports the original CSS URL even when the link is redirected.
        const failed = scenario.startsWith('entry') ? !probe.failures.length : scenario === 'css'
          ? probe.cssFailed && probe.failures.some(message => /preload CSS/i.test(message))
          : probe.failures.some(message => message.includes('InboxPage-missing.js'));
        assert(failed, 'Missing injected asset failure');
      } else {
        assert(!probe.failures.length && !sessionStorage.getItem(key), 'Misclassified application error');
      }
      log.textContent += scenario + ': ' + (expected - 1) + ' reloads\n';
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
    const prior = sessionStorage.getItem(key);
    const cases = single ? [single] : scenarios;
    try {
      for (const scenario of cases) await exercise(scenario);
    } finally {
      if (prior === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, prior);
    }
    return 'PASS asset recovery ' + cases.join(' / ');
  })().catch(error => 'FAIL ' + log.textContent + error.message)
    .then(result => {
      const output = document.createElement('output');
      output.textContent = result;
      document.body.append(output);
    });
}
