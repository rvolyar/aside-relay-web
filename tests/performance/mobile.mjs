import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, devices, webkit } from '@playwright/test';
import { MockAside, SESSION_A } from '../e2e/fixture.ts';

const { values } = parseArgs({
  options: {
    baseline: { type: 'string' },
    runs: { type: 'string', default: '5' },
    engine: { type: 'string', default: 'both' },
  },
});
const runs = Number(values.runs);
assert(Number.isInteger(runs) && runs > 0, '--runs must be a positive integer');
assert(['both', 'chromium', 'webkit'].includes(values.engine), 'Unknown engine');
const candidate = resolve(import.meta.dirname, '../..');
const roots = values.baseline ? { baseline: resolve(values.baseline), candidate } : { candidate };
const mime = {
  '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};
const content = Array.from({ length: 825 }, (_, seq) => {
  const paragraph = seq % 7 ? '' : '\n\n' + 'The synthetic mobile transcript includes longer messages and variable row heights. '.repeat(16);
  const code = seq % 13 ? '' : '\n\n```js\nconst entries = sample.map(item => item.value);\n```';
  return {
    seq, role: seq % 2 ? 'assistant' : 'user', ts: 1780000000000 + seq,
    blocks: [{ type: 'text', text: 'Benchmark turn ' + seq + paragraph + code }],
    ...(seq % 2 ? { responseId: 'benchmark-response-' + seq } : {}),
  };
});
const lastTurn = 'Benchmark turn 824';

async function serve(root) {
  const dist = join(root, 'web/dist');
  const index = await readFile(join(dist, 'index.html'));
  const files = new Map();
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (!extname(path)) {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(index);
      return;
    }
    const isAsset = /^\/assets\/[\w.-]+$/.test(path);
    const isIcon = /^\/icons\/[\w.-]+$/.test(path);
    if (!isAsset && !isIcon) {
      res.writeHead(404).end();
      return;
    }
    const target = join(isAsset ? dist : join(root, 'web'), path);
    try {
      if (!files.has(target)) {
        const [identity, gzip] = await Promise.all([readFile(target), readFile(target + '.gz').catch(() => undefined)]);
        files.set(target, { identity, gzip });
      }
      const { identity, gzip } = files.get(target);
      const compressed = gzip && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
      res.writeHead(200, {
        'Content-Type': mime[extname(path)] ?? 'application/octet-stream',
        'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
        ...(compressed ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
      }).end(compressed ? gzip : identity);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

async function getMetrics(page) {
  return page.evaluate(() => {
    const entries = performance.getEntriesByType('resource');
    const scripts = entries.filter(entry => /\/assets\/.*\.(js|css)(?:\?|$)/.test(entry.name));
    const paints = performance.getEntriesByType('paint');
    return {
      scriptStyleKiB: scripts.reduce((sum, entry) => sum + entry.encodedBodySize, 0) / 1024,
      scriptStyleRequests: scripts.length,
      firstContentfulPaintMs: paints.find(entry => entry.name === 'first-contentful-paint')?.startTime ?? null,
    };
  });
}

async function measure(browser, engine, url) {
  const context = await browser.newContext({
    ...devices[engine === 'webkit' ? 'iPhone 13' : 'Pixel 5'],
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    const mock = new MockAside(page);
    mock.tabs = [];
    await mock.install();
    let initialTailRequests = 0;
    let initialTailBytes = 0;
    let olderRequests = 0;
    await page.route('**/api/sessions/' + SESSION_A + '/messages?*', async route => {
      const query = new URL(route.request().url()).searchParams;
      const end = Number(query.get('before') ?? content.length);
      const start = Math.max(0, end - Number(query.get('tail') ?? 400));
      const body = JSON.stringify({ sessionId: SESSION_A, messages: content.slice(start, end),
        offset: end * 64, nextSeq: end, running: false, hasOlder: start > 0 });
      if (query.has('before')) olderRequests += 1;
      else {
        initialTailRequests += 1;
        initialTailBytes += Buffer.byteLength(body);
      }
      await route.fulfill({ contentType: 'application/json', body });
    });
    if (engine === 'chromium') {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 75, downloadThroughput: 1_600_000 / 8, uploadThroughput: 750_000 / 8,
        connectionType: 'cellular4g',
      });
    }

    await page.goto(url + '/c/' + SESSION_A, { waitUntil: 'commit' });
    const ready = await page.waitForFunction(last => {
      const composer = document.querySelector('#draft');
      const row = [...document.querySelectorAll('[data-message-id]')].find(item => item.textContent?.includes(last));
      return composer && !composer.disabled && row?.getBoundingClientRect().height > 0 ? performance.now() : false;
    }, lastTurn, { timeout: 30_000 });
    const longChatReadyMs = await ready.jsonValue();
    const startup = await getMetrics(page);
    await page.waitForFunction(() => document.querySelector('#draft')?.disabled === false);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('Mobile performance check');
    const inputToPaintMs = await composer.evaluate(element => new Promise(resolve => {
      element.addEventListener('input', () => {
        const start = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
      }, { once: true });
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setValue.call(element, element.value + '!');
      element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '!' }));
    }));
    assert.equal(await composer.inputValue(), 'Mobile performance check!');
    await composer.blur();

    const frameTimes = await page.locator('#chatScroll').evaluate(element => new Promise(resolve => {
      const intervals = [];
      let previous = 0;
      function step(now) {
        if (previous) intervals.push(now - previous);
        previous = now;
        element.scrollBy(0, intervals.length <= 35 ? -220 : 220);
        if (intervals.length < 70) requestAnimationFrame(step);
        else resolve(intervals);
      }
      requestAnimationFrame(step);
    }));
    const scrollP95Ms = quantile(frameTimes, 0.95);
    const scrollSlowFrames = frameTimes.filter(ms => ms > 34).length;

    await page.locator('#chatScroll').evaluate(element => {
      element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 }));
      element.scrollTo({ top: 0, behavior: 'instant' });
    });
    const start = performance.now();
    for (let index = 0; olderRequests === 0 && index < 80; index++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert(olderRequests > 0, 'Older history never loaded');
    const olderRequestMs = performance.now() - start;

    const drawerStart = performance.now();
    await page.getByRole('button', { name: 'Open conversations' }).click();
    await page.getByRole('complementary', { name: 'Conversations' }).getByRole('textbox', { name: 'Search conversations' }).waitFor();
    const drawerMs = performance.now() - drawerStart;
    await page.getByRole('button', { name: /^Bravo conversation/ }).click();
    await page.getByText('I am waiting for approval.').waitFor();
    await page.getByRole('button', { name: 'Open conversations' }).click();
    await page.getByRole('button', { name: /^Settings/ }).click();
    const settingsStart = performance.now();
    await page.getByRole('switch', { name: 'Dark mode' }).waitFor();
    const settingsMs = performance.now() - settingsStart;
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'hidden' });

    await composer.fill('Benchmark reply');
    const sendStart = performance.now();
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.getByText('Streamed assistant reply.', { exact: true }).waitFor({ timeout: 10_000 });
    const sendToReplyMs = performance.now() - sendStart;
    await page.getByRole('button', { name: 'Open conversations' }).click();
    await page.getByRole('button', { name: /^Alpha conversation/ }).click();
    await page.getByText(lastTurn, { exact: false }).last().waitFor();
    assert.equal(mock.unexpected.length, 0, mock.unexpected.join(', '));
    return { longChatReadyMs, ...startup, inputToPaintMs, scrollP95Ms, scrollSlowFrames,
      olderRequestMs, drawerMs, settingsMs, sendToReplyMs,
      tailRequestsAfterReopen: initialTailRequests, tailKiBAfterReopen: initialTailBytes / 1024 };
  } finally {
    await context.close();
  }
}

function quantile(numbers, portion) {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * portion) - 1)];
}

const servers = Object.fromEntries(await Promise.all(
  Object.entries(roots).map(async ([label, root]) => [label, await serve(root)]),
));
const results = {};
try {
  for (const [engine, launcher] of Object.entries({ chromium, webkit })) {
    if (values.engine !== 'both' && values.engine !== engine) continue;
    const browser = await launcher.launch();
    try {
      const samples = Object.fromEntries(Object.keys(servers).map(label => [label, []]));
      for (let run = 0; run < runs; run++) {
        const variants = Object.entries(servers);
        if (run % 2) variants.reverse();
        for (const [label, { url }] of variants) {
          const metrics = await measure(browser, engine, url);
          samples[label].push(metrics);
          process.stderr.write(engine + ' ' + label + ' ' + (run + 1) + '/' + runs + '\n');
        }
      }
      results[engine] = Object.fromEntries(Object.entries(samples).map(([label, rows]) => [
        label, {
          median: Object.fromEntries(Object.keys(rows[0]).map(key => {
            const numbers = rows.map(row => row[key]).filter(value => value !== null);
            return [key, numbers.length ? Math.round(quantile(numbers, 0.5) * 10) / 10 : null];
          })),
          samples: rows,
        },
      ]));
    } finally {
      await browser.close();
    }
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await Promise.all(Object.values(servers).map(({ server }) => new Promise(resolve => server.close(resolve))));
}
