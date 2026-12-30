// Independent HTTP driver for the Go PostgreSQL and reader tests. Only the private pipe carries
// synthetic session cookies. Do not log, follow redirects or use a proxy.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';

const { url, cookies, paths, bursts, expected, headers, trace, volatile, unique, width = 128 } = JSON.parse(readFileSync(0, 'utf8'));
const origin = new URL(url);
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(origin.protocol, 'http:');
assert(origin.port && !origin.username && !origin.password);
assert(paths.every(path => /^\/(?:console-test\/)?admin\/api\/v1\/mail-box\/(?:inbox|messages(?:\/\d+(?:\/html)?)?|unread|arrival-trend|recent-arrivals)\?/.test(path)));
assert(Number.isInteger(width) && width > 0 && width <= 128);

const workers = Array.from({ length: width }, () =>
  new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 }));

function one(i, start, wave) {
  const key = unique ? wave * width + i : (i + wave) % paths.length;
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: origin.hostname, port: origin.port, path: paths[key], agent: workers[i],
      timeout: 12000, headers: { ...headers, cookie: cookies[i % cookies.length] },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.once('end', () => {
        const elapsed = performance.now() - start;
        let body = Buffer.concat(chunks);
        if (volatile?.[key]) {
          // Only the server wall clock may change during a timed wave.
          const value = JSON.parse(body);
          const field = volatile[key];
          assert.ok(Number.isSafeInteger(value[field]));
          value[field] = 0;
          body = JSON.stringify(value);
        }
        const digest = createHash('sha256').update(body).digest('hex');
        if (response.statusCode !== 200 || response.headers['cache-control'] !== 'no-store' ||
            digest !== expected[key]) {
          reject(new Error('Inbox response mismatch for case ' + key));
          return;
        }
        resolve(elapsed);
      });
    });
    request.on('timeout', () => request.destroy(new Error('Inbox response timeout')));
    request.on('error', reject);
  });
}

const reports = [], markers = [], gaps = [];
let measuredAt, elapsedMs;
let previous = Date.now();
const sampler = trace && setInterval(() => {
  const now = Date.now();
  if (now - previous > 25) gaps.push([previous, now - previous]);
  previous = now;
}, 8);
try {
  for (let wave = -1; wave < bursts; ++wave) {
    if (trace) markers.push(Date.now());
    const start = performance.now();
    if (wave === 0) measuredAt = start;
    const times = await Promise.all(workers.map((_, i) => one(i, start, unique ? wave + 1 : Math.max(0, wave))));
    if (wave >= 0) reports.push(times);
  }
  elapsedMs = performance.now() - measuredAt;
} finally {
  if (trace) {
    markers.push(Date.now());
    clearInterval(sampler);
  }
  for (const worker of workers) worker.destroy();
}
console.log(JSON.stringify({ reports, markers, gaps, elapsedMs }));
