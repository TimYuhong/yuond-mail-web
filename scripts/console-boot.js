// Inlined after bundling so even the entry's static imports pass through the
// same checks as lazy routes. No request is made for an unused chunk.
(() => {
  const hashes = __CONSOLE_INTEGRITY__;
  const requests = new Map();
  const failures = new Map();
  const recovered = new Map();
  const htmlMessage = '静态资源地址返回了网页，请检查部署路径和服务器回退规则。';
  const isHtml = record => /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(record?.contentType);
  const meta = document.querySelector('meta[property=csp-nonce]');
  const nonce = document.currentScript.nonce || meta?.nonce || meta?.getAttribute('nonce');

  // Older browsers expose a failed preload's 200 status without its MIME.
  // Inspect headers only on that failure path. No redirects or module imports.
  async function missingMimeIsHtml(record, href) {
    if (record?.responseStatus !== 200 || record.contentType || navigator.onLine === false) return false;
    try {
      const reply = await fetch(href, {
        method: 'HEAD', mode: 'same-origin', redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(750),
      });
      return reply.status === 200 && isHtml({ contentType: reply.headers.get('content-type') });
    } catch {
      return false;
    }
  }

  function prepare(url) {
    if (requests.has(url)) return requests.get(url);
    const name = url.slice(url.lastIndexOf('/') + 1);
    const style = name.endsWith('.css');
    const integrity = hashes[name];
    if (typeof integrity !== 'string') throw new Error('Unknown console asset');

    const loading = new Promise((resolve, reject) => {
      function attempt(previous) {
        const link = document.createElement('link');
        // modulepreload/import would commit a failed descendant to the module
        // map. A regular preload can fail integrity and be retried before that.
        link.rel = style ? 'stylesheet' : 'preload';
        if (!style) link.as = 'script';
        link.crossOrigin = 'anonymous';
        link.integrity = 'sha256-' + integrity;
        if (nonce) link.nonce = nonce;
        const attemptNumber = failures.get(url) || 0;
        link.href = attemptNumber ? url + '?retry=' + attemptNumber : url;
        const failed = async () => {
          failures.set(url, attemptNumber + 1);
          const record = performance.getEntriesByName(link.href).at(-1);
          // Never include the private admin prefix, URL parameters or mail.
          console.warn('[console asset]', name, record?.responseStatus || 'unknown',
            record?.contentType || 'unknown', record?.decodedBodySize ?? 'unknown');
          // A successful response containing the app shell is a routing error.
          // Never retry it automatically or pass it to the module loader.
          // Real 404/5xx responses may also have HTML error bodies.
          if ((isHtml(record) && (!record.responseStatus || record.responseStatus < 400)) ||
              await missingMimeIsHtml(record, link.href)) {
            link.remove();
            const error = new Error(htmlMessage);
            error.name = 'ConsoleAssetHtmlError';
            reject(error);
          } else if (!previous && navigator.onLine !== false) {
            setTimeout(() => attempt(link), 150);
          } else {
            link.remove();
            reject(new Error('Unable to preload ' + (style ? 'CSS' : 'JS') + ' for ' + name));
          }
        };
        link.onerror = failed;
        link.onload = () => {
          const record = performance.getEntriesByName(link.href).at(-1);
          const mime = record?.contentType;
          if (isHtml(record) || (!style && mime && !/javascript|ecmascript/i.test(mime))) return failed();
          // Chromium can hand the first failed preload to import() even
          // after a second link loaded successfully at the same URL. Remap
          // only this not-yet-imported dependency, never its healthy parents.
          if (!style && attemptNumber) {
            const map = document.createElement('script');
            recovered.set(url, link.href);
            map.type = 'importmap';
            if (nonce) map.nonce = nonce;
            map.textContent = JSON.stringify({ imports: { [url]: link.href } });
            document.head.appendChild(map);
          }
          failures.delete(url);
          resolve();
        };
        // Preserve the cascade order when a shared stylesheet fails.
        if (previous) previous.replaceWith(link);
        else document.head.appendChild(link);
      }
      attempt();
    }).catch(error => {
      requests.delete(url);
      throw error;
    });
    requests.set(url, loading);
    return loading;
  }

  window.__yuondPreload = async (load, paths = [], base = document.baseURI) => {
    try {
      await Promise.all(paths.map(path => prepare(new URL(path, base).href)));
      // Some older engines ignore import maps installed after the entry.
      // Only redirect a bare Vite import to its already verified recovery.
      // Preserve arbitrary callbacks and projections such as import().then().
      if (recovered.size && paths.length) {
        const target = new URL(paths[0], base).href;
        const verified = recovered.get(target);
        if (verified) {
          const direct = /^\(\)\s*=>\s*import\(\s*["'](\.\/[\w.-]+\.js)["']\s*\)$/.exec(Function.prototype.toString.call(load));
          if (direct && new URL(direct[1], base).href === target) return await import(verified);
        }
      }
      return await load();
    } catch (error) {
      const event = new Event('vite:preloadError', { cancelable: true });
      event.payload = error;
      if (window.dispatchEvent(event)) throw error;
    }
  };

  const entry = document.getElementById('console-entry').content;
  const src = entry.querySelector('script').getAttribute('src');
  const paths = [src, ...Array.from(entry.querySelectorAll('link'), link => link.getAttribute('href'))];
  const status = document.getElementById('console-boot');
  const retry = status.querySelector('button');
  function start() {
    retry.hidden = true;
    status.querySelector('span').textContent = '正在加载邮箱…';
    window.__yuondPreload(() => import(src), paths).catch(error => {
      status.querySelector('span').textContent = error?.name === 'ConsoleAssetHtmlError'
        ? htmlMessage : '邮箱未能启动，请检查网络后重试。';
      retry.hidden = false;
    });
  }
  retry.onclick = start;
  start();
})();
