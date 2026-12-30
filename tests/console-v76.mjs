// Launched by TestPublicReaderChromium against its private httptest server only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = createRequire(import.meta.url)('playwright');
const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const token = process.env.TEST_READER_TOKEN;
assert.match(token, /^icm_/);
const tokenPath = '/api/v1/view?token=' + token;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

async function check(width, height, link, reduced) {
  const mobile = width <= 767 || (width <= 1023 && height <= 500);
  const context = await browser.newContext({
    viewport: { width, height }, hasTouch: mobile, isMobile: mobile,
    reducedMotion: reduced ? 'reduce' : 'no-preference', colorScheme: reduced ? 'dark' : 'light',
  });
  const bad = [];
  const page = await context.newPage();
  page.setDefaultTimeout(4500);
  page.on('pageerror', err => bad.push(err.message));
  page.on('response', response => {
    if (response.status() >= 400 && response.status() !== 401) bad.push('HTTP ' + response.status());
    if (response.url().includes('/viewer-assets/') && response.url().endsWith('.js') &&
        !response.headers()['content-type']?.includes('javascript')) bad.push('wrong module MIME type');
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || request.method() !== 'GET' || request.headers().referer ||
        url.pathname.includes('admin') || url.pathname.includes('/assets/')) {
      bad.push('unexpected target: ' + url.pathname);
      return route.abort();
    }
    if (url.pathname.endsWith('/messages/23')) await delay(160);
    return route.continue();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
  });
  try {
    const invalid = await page.goto(origin + '/html/Invalid0');
    assert.equal(invalid.status(), 401);
    await page.getByRole('heading',{name:'链接已失效'}).waitFor();
    await page.goto(origin + '/html');
    await page.locator('#link').fill('不可用');
    await page.locator('form button').click();
    await page.getByRole('alert').waitFor();
    const raw = link === tokenPath ? 'https://links.invalid' + tokenPath : 'box@reader.test----https://links.invalid/json/Short001';
    await page.locator('#link').fill(raw);
    await page.locator('form button').click();
    await page.waitForURL(origin + link);
    const rows = page.locator('.reader-open');
    await rows.first().waitFor();
    await page.getByText('实时接收').waitFor();
    assert.equal(await page.locator('aside .list-hover-pill').evaluate(el => getComputedStyle(el).position), 'absolute');
    assert.equal(await rows.count(), 20);
    assert.equal(await page.locator('body').evaluate(el => el.scrollWidth <= innerWidth), true);
    if (mobile) {
      assert.equal(await page.locator('article').isVisible(), false);
      await rows.first().tap();
    }
    await page.locator('article h3').waitFor();
    assert.equal(await page.locator('article h3').innerText(), '测试来信 24');
    assert.equal(await page.getByText('删除邮件').isVisible(), false);
    const iframe = page.frameLocator('iframe');
    await iframe.getByText('合成邮件').waitFor();
    assert.equal(await iframe.locator('script').count(), 0);
    const copy = page.locator('article .latest-mail-otp');
    await copy.click();
    await page.locator('article [data-copy-state="copied"]').waitFor();
    assert.equal(await page.evaluate(() => window.copied), '582174');
    if (process.env.READER_SCREENSHOTS) {
      await page.screenshot({path: process.env.READER_SCREENSHOTS + '/reader-' + width + '.png'});
    }
    await page.getByText('纯文本', {exact:true}).click();
    await page.locator('article pre').waitFor();
    assert.match(await page.locator('article pre').innerText(), /582174/);
    await page.getByText('网页', {exact:true}).click();
    await iframe.getByText('合成邮件').waitFor();
    assert.equal(await page.locator('body').evaluate(el => el.scrollWidth <= innerWidth), true);
    if (mobile) await page.getByLabel('返回列表').tap();
    if (!mobile) {
      await rows.nth(1).click();
      await rows.nth(2).click();
      await page.locator('article h3').filter({hasText:'测试来信 22'}).waitFor();
      await delay(230);
      assert.equal(await page.locator('article h3').innerText(), '测试来信 22');
      await page.locator('li .latest-mail-otp').first().click();
      await page.locator('li [data-copy-state="copied"]').first().waitFor();
    }
    assert.equal(await page.evaluate(() => document.body.innerHTML.includes('icm_')), false);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0,0]);
    const more = page.getByText('加载更多', {exact:true});
    if (mobile) await more.tap(); else await more.click();
    await rows.nth(22).waitFor();
    assert.equal(await rows.count(), 23);
    if (mobile) {
      await page.locator('[data-slot="scroll-area-viewport"]').evaluate(el => { el.scrollTop = el.scrollHeight; });
      await rows.last().tap();
      await page.locator('article h3').waitFor();
      await page.keyboard.press('Escape');
      await rows.last().waitFor();
      assert(await rows.last().evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1));
    }
    await page.route('**/messages?*', route => route.fulfill({ status: 401, json: {detail:'unauthorized'} }));
    await page.getByLabel('刷新邮件').click();
    await page.getByRole('heading',{name:'链接已失效'}).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /582174|reader\.example\.test|合成邮件/);
    assert.equal(await page.locator('iframe').count(), 0);
    await page.unroute('**/messages?*');
    await page.route('**/events*', route => route.fulfill({
      status: 200, contentType: 'text/event-stream', body: 'event: revoked\ndata: {}\n\n',
    }));
    await page.goto(origin + link);
    await page.getByRole('heading',{name:'链接已失效'}).waitFor();
    assert.equal(await rows.count(), 0);
    assert.deepEqual(bad, []);
    console.log(width, height, reduced ? 'dark/reduced' : 'light', mobile ? 'touch' : 'mouse', 'passed');
  } catch(error) {
    console.log('browser errors', bad);
    if (process.env.READER_SCREENSHOTS) await page.screenshot({path: process.env.READER_SCREENSHOTS + '/failure-' + width + '.png'});
    throw error;
  } finally { await context.close(); }
}
async function checkLegacy() {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  for (const path of ['/html/Short001',tokenPath]) {
    await page.goto(origin + '/');
    await page.locator('#inp').fill(path);
    await page.locator('#go').click();
    await page.waitForURL(origin + path);
    await page.locator('#reader-subject').filter({hasText:'测试来信 24'}).waitFor();
    await page.frameLocator('#mail-frame').getByText('合成邮件').waitFor();
    assert.equal(await page.locator('#otp-code').textContent(), '582174');
    assert.equal(await page.evaluate(token => document.documentElement.innerHTML.includes(token), token), false);
  }
  await page.close();
  console.log('legacy switch, short code and token passed');
}
try {
  if (process.argv[3] === 'legacy') await checkLegacy();
  else {
    await check(1440, 900, '/html/Short001', false);
    await check(1024, 1200, tokenPath, true);
    await check(390, 844, '/html/Short001', false);
    await check(320, 640, tokenPath, true);
    await check(844, 390, tokenPath, false);
  }
} finally { await browser.close(); }
