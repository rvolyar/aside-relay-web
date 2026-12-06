import type { Page } from '@playwright/test';
import { expect, SESSION_A, test } from '../fixture';

test.use({ serviceWorkers: 'block', actionTimeout: 6_000 });

const sessionFile = `/api/sessions/${SESSION_A}/file/`;
const nativeArtifact = `/api/native/files/sessions/${SESSION_A}/artifacts/`;

async function useShareSheet(page: Page, cancel = false) {
  await page.addInitScript(cancel => {
    Object.defineProperties(navigator, {
      standalone: { configurable: true, value: true },
      canShare: { configurable: true, value: () => true },
      share: { configurable: true, value: async ({ files }: ShareData) => {
        const file = files?.[0];
        if (file) document.documentElement.dataset.auditShared = `${file.name}|${file.type}|${file.size}`;
        if (cancel) throw new DOMException('Share sheet canceled', 'AbortError');
      } },
    });
  }, cancel);
}

const formats = [
  { extension: 'mp3', tag: 'audio', mime: 'audio/mpeg' },
  { extension: 'mp4', tag: 'video', mime: 'video/mp4' },
] as const;
const mediaLinks = [
  { name: 'relative player', source: (file: string) => `artifacts/${file}`, prefix: sessionFile + 'artifacts/' },
  { name: 'explicit player URL', source: (file: string) => sessionFile + 'tmp/' + file, prefix: sessionFile + 'tmp/' },
  { name: 'uploaded media', source: (file: string) => '/api/upload/' + file, prefix: '/api/upload/' },
  { name: 'cache-busting query', source: (file: string) => sessionFile + 'tmp/' + file + '?v=2026', prefix: sessionFile + 'tmp/', suffix: '?v=2026' },
  { name: 'playback position fragment', source: (file: string) => 'artifacts/' + file + '#t=12', prefix: sessionFile + 'artifacts/', suffix: '#t=12' },
  { name: 'standalone save', source: (file: string) => sessionFile + 'tmp/' + file, prefix: sessionFile + 'tmp/', share: true },
  { name: 'failed save then canceled share', source: (file: string) => '/api/upload/' + file, prefix: '/api/upload/', share: true, retry: true },
  { name: 'decoder failure and close', source: (file: string) => sessionFile + 'artifacts/' + file, prefix: sessionFile + 'artifacts/', decodeError: true },
];

for (const [typeIndex, { extension, tag, mime }] of formats.entries()) {
  for (const [flowIndex, flow] of mediaLinks.entries()) {
    const id = 57 + typeIndex * mediaLinks.length + flowIndex;
    test(`AUD-A${String(id).padStart(3, '0')} ${extension.toUpperCase()} ${flow.name}`, async ({ page, mockAside }) => {
      mockAside.tabs = [];
      mockAside.allowConsoleError(/^(Button failed to load, iconName = .*blob:|Failed to load resource)/);
      const filename = `Audit clip.${flowIndex === 1 ? extension.toUpperCase() : extension}`;
      const encoded = encodeURIComponent(filename);
      const path = flow.prefix + encoded + (flow.suffix ?? '');
      const heading = 'Audit recording';
      const label = extension.toUpperCase();
      let fetchCount = 0;
      mockAside.messages.get(SESSION_A)!.push({ seq: 2, role: 'assistant', ts: 1, blocks: [
        { type: 'text', text: `[${heading}](${flow.source(encoded)})` },
      ] });
      if (flow.share) await useShareSheet(page, flow.retry);
      await page.route(url => url.pathname === new URL(path, 'http://localhost').pathname, route => {
        if (route.request().resourceType() !== 'fetch') return route.fulfill({ status: 204 });
        fetchCount += 1;
        if (flow.retry && fetchCount === 1) return route.fulfill({ status: 503, json: { detail: 'Unavailable' } });
        return route.fulfill({ contentType: mime, body: 'audit fixture' });
      });
      await page.goto('/c/' + SESSION_A);
      const link = page.getByRole('link', { name: heading, exact: true });
      await expect(link).toHaveAttribute('href', path);
      await expect(link).toHaveAttribute('aria-haspopup', 'dialog');
      await link.click();
      const player = page.getByRole('dialog', { name: heading, exact: true });
      const element = player.locator(tag);
      await expect(element).toHaveAttribute('src', path);
      if (tag === 'video') {
        await expect(element).toHaveAttribute('playsinline', '');
        await expect(player.getByRole('button', { name: 'Play video' })).toBeVisible();
      } else {
        await expect(element).toHaveAttribute('controls', '');
      }
      if (flow.share) {
        const download = player.getByRole('button', { name: `Download ${label}` });
        await download.click();
        if (flow.retry) {
          await expect(player.getByText('Could not download the file. Try again.')).toBeVisible();
          await download.click();
        }
        const save = player.getByRole('button', { name: `Save ${label}` });
        await save.click();
        await expect(page.locator('html')).toHaveAttribute('data-audit-shared', [filename, mime, '13'].join('|'));
        await expect(save).toBeVisible();
        expect(fetchCount).toBe(flow.retry ? 2 : 1);
      } else {
        await expect(player.getByRole('link', { name: `Download ${label}` })).toHaveAttribute('href', path);
      }
      if (flow.decodeError) {
        await element.dispatchEvent('error');
        await expect(player.getByText(new RegExp(`Could not play this ${tag} here`))).toBeVisible();
      }
      await player.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(player).toHaveCount(0);
      await expect(page).toHaveURL('/c/' + SESSION_A);
      expect(page.context().pages()).toHaveLength(1);
    });
  }
}

const pdfOrigins = [
  ['relative temporary file', 'tmp/', sessionFile + 'tmp/'],
  ['relative artifact', 'artifacts/', nativeArtifact + 'artifacts/'],
  ['native artifact URL', nativeArtifact + 'output/', nativeArtifact + 'output/'],
  ['uploaded PDF', '/api/upload/', '/api/upload/'],
] as const;
const pdfFlows = [
  { name: 'render first page and advance', fragment: '', start: 1 },
  { name: 'deep link to second page and reverse', fragment: '#page=2', start: 2 },
  { name: 'recover after malformed content', fragment: '#page=700', start: 2, retry: true },
  { name: 'zoom then save', fragment: '#page=-10', start: 1, save: true },
] as const;

for (const [sourceIndex, [sourceName, inputPrefix, routePrefix]] of pdfOrigins.entries()) {
  for (const [flowIndex, flow] of pdfFlows.entries()) {
    const id = 73 + sourceIndex * pdfFlows.length + flowIndex;
    test(`AUD-A${String(id).padStart(3, '0')} PDF ${sourceName} ${flow.name}`, async ({ page, mockAside }) => {
      mockAside.tabs = [];
      const filename = 'Book résumé.pdf';
      const encoded = encodeURIComponent(filename);
      const target = routePrefix + encoded;
      const label = 'Open the report';
      const hasRetry = 'retry' in flow;
      await useShareSheet(page);
      let requests = 0;
      await page.route(url => url.pathname === target, route => {
        requests++;
        if (hasRetry && requests === 1) return route.fulfill({ contentType: 'application/json', body: '{"detail":"invalid file"}' });
        return route.fulfill({ contentType: 'application/pdf', path: 'tests/fixtures/preview-two-pages.pdf' });
      });
      mockAside.messages.get(SESSION_A)!.push({ seq: 2, role: 'assistant', ts: 1, blocks: [
        { type: 'text', text: `[${label}](${inputPrefix}${encoded}${flow.fragment})` },
      ] });
      await page.goto('/c/' + SESSION_A);
      const link = page.getByRole('link', { name: label });
      await expect(link).toHaveAttribute('href', target + flow.fragment);
      await link.click();
      const reader = page.getByRole('dialog', { name: label, exact: true });
      if (hasRetry) {
        await expect(reader.getByText('Could not open this PDF.')).toBeVisible();
        await expect(reader.getByRole('button', { name: 'Save PDF' })).toBeDisabled();
        await reader.getByRole('button', { name: 'Try again' }).click();
      }
      const canvas = reader.getByRole('img', { name: `PDF page ${flow.start}` });
      await expect(canvas).toBeVisible();
      const color = await canvas.evaluate((element: HTMLCanvasElement) =>
        Array.from(element.getContext('2d')!.getImageData(20, 20, 1, 1).data));
      expect(color).toEqual(flow.start === 1 ? [255, 0, 0, 255] : [0, 0, 255, 255]);
      if ('save' in flow) {
        const originalWidth = (await canvas.boundingBox())!.width;
        await reader.getByRole('button', { name: 'Zoom in' }).click();
        await expect.poll(async () => (await canvas.boundingBox())?.width ?? 0).toBeGreaterThan(originalWidth);
        await reader.getByRole('button', { name: 'Save PDF' }).click();
        await expect(page.locator('html')).toHaveAttribute('data-audit-shared', /^Book résumé\.pdf\|application\/pdf\|[1-9]\d+$/);
      } else {
        await reader.getByRole('button', { name: flow.start === 1 ? 'Next page' : 'Previous page' }).click();
        await expect(reader.getByRole('img', { name: `PDF page ${3 - flow.start}` })).toBeVisible();
      }
      await reader.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(reader).toBeHidden();
      await expect(page).toHaveURL('/c/' + SESSION_A);
      expect(requests).toBe(hasRetry ? 2 : 1);
    });
  }
}

for (const [index, extension] of ['mp3', 'mp4', 'pdf', 'wav'].entries()) {
  for (const [modeIndex, standalone] of [false, true].entries()) {
    const id = 89 + index * 2 + modeIndex;
    test(`AUD-A${String(id).padStart(3, '0')} external ${extension} from ${standalone ? 'Home Screen app' : 'browser tab'}`, async ({ page, context, mockAside }) => {
      mockAside.tabs = [];
      if (standalone) await useShareSheet(page);
      const target = `https://media.example.test/sample.${extension}?source=relay`;
      await context.route('https://media.example.test/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Mock external host</h1>' }));
      mockAside.messages.get(SESSION_A)!.push({ seq: 2, role: 'assistant', ts: 1, blocks: [
        { type: 'text', text: `[Source recording](${target})` },
      ] });
      await page.goto('/c/' + SESSION_A);
      const link = page.getByRole('link', { name: 'Source recording' });
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', /noopener/);
      const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
      await expect(popup.getByRole('heading', { name: 'Mock external host' })).toBeVisible();
      expect(await popup.evaluate(() => window.opener)).toBeNull();
      await popup.close();
      await expect(page).toHaveURL('/c/' + SESSION_A);
    });
  }
}
