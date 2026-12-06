import { expect, SESSION_A, test } from '../fixture';

test.use({ serviceWorkers: 'block', actionTimeout: 6_000 });

const sources = [
  { title: 'relative image', markdownPath: 'tmp/overview.png', expectedPath: `/api/sessions/${SESSION_A}/file/tmp/overview.png` },
  { title: 'encoded artifact', markdownPath: 'artifacts/%E6%9D%B1%E4%BA%AC%20photo.webp', expectedPath: `/api/sessions/${SESSION_A}/file/artifacts/%E6%9D%B1%E4%BA%AC%20photo.webp` },
  { title: 'uploaded image', markdownPath: '/api/upload/close-up.jpg', expectedPath: '/api/upload/close-up.jpg' },
  { title: 'external image', markdownPath: 'https://media.example.test/panorama.png', expectedPath: 'https://media.example.test/panorama.png' },
] as const;
const gestures = ['zoom-buttons', 'keyboard-zoom', 'wheel-zoom', 'pan-after-zoom', 'escape',
  'dismiss-and-reopen', 'rotate-while-zoomed', 'drag-to-dismiss'] as const;
const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="500"><rect width="1200" height="500" fill="#3a83f7"/></svg>';

for (const [sourceIndex, source] of sources.entries()) {
  for (const [gestureIndex, gesture] of gestures.entries()) {
    const id = 97 + sourceIndex * gestures.length + gestureIndex;
    test(`AUD-A${String(id).padStart(3, '0')} ${source.title} ${gesture}`, async ({ page, mockAside }) => {
      mockAside.tabs = [];
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.route(url => url.pathname === new URL(source.expectedPath, 'http://localhost').pathname,
        route => route.fulfill({ contentType: 'image/svg+xml', body: picture }));
      const label = 'Blue panorama from the report';
      mockAside.messages.get(SESSION_A)!.push({ seq: 2, role: 'assistant', ts: 1, blocks: [
        { type: 'text', text: `![${label}](${source.markdownPath})` },
      ] });
      await page.goto('/c/' + SESSION_A);
      const thumbnail = page.getByRole('img', { name: label, exact: true });
      await expect(thumbnail).toHaveAttribute('src', source.expectedPath);
      await thumbnail.click();
      const viewer = page.getByRole('dialog', { name: 'Image', exact: true });
      const image = viewer.getByRole('img', { name: 'Expanded attachment' });
      const surface = viewer.getByRole('region', { name: 'Zoomable image' });
      const zoomIn = viewer.getByRole('button', { name: 'Zoom in' });
      const zoomOut = viewer.getByRole('button', { name: 'Zoom out' });
      const fit = viewer.getByRole('button', { name: 'Reset zoom, 100%', exact: true });
      const close = viewer.getByRole('button', { name: 'Close image', exact: true });
      await expect(image).toHaveAttribute('src', source.expectedPath);
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1200);
      await expect(zoomOut).toBeDisabled();
      const enlarged = () => expect(fit).toHaveCount(0);

      switch (gesture) {
        case 'zoom-buttons':
          await zoomIn.click();
          await enlarged();
          await zoomOut.click();
          await expect(fit).toBeVisible();
          break;
        case 'keyboard-zoom':
          await surface.press('=');
          await enlarged();
          await surface.press('0');
          await expect(fit).toBeVisible();
          break;
        case 'wheel-zoom':
          await surface.dispatchEvent('wheel', { deltaY: -150, clientX: 180, clientY: 250 });
          await enlarged();
          await viewer.getByRole('button', { name: /^Reset zoom,/ }).click();
          await expect(fit).toBeVisible();
          break;
        case 'pan-after-zoom': {
          await zoomIn.click();
          await zoomIn.click();
          await enlarged();
          const origin = await image.evaluate(element => element.getBoundingClientRect().left);
          await surface.press('ArrowRight');
          await expect.poll(() => image.evaluate(element => element.getBoundingClientRect().left)).toBeLessThan(origin);
          break;
        }
        case 'escape':
          await surface.press('Escape');
          await expect(viewer).toBeHidden();
          break;
        case 'dismiss-and-reopen':
          await zoomIn.click();
          await enlarged();
          await close.click();
          await expect(viewer).toBeHidden();
          await thumbnail.click();
          await expect(fit).toBeVisible();
          await expect(zoomOut).toBeDisabled();
          break;
        case 'rotate-while-zoomed': {
          await zoomIn.click();
          await enlarged();
          const original = page.viewportSize()!;
          await page.setViewportSize({ width: original.height, height: original.width });
          await expect(image).toBeVisible();
          await expect(close).toBeInViewport();
          await enlarged();
          break;
        }
        case 'drag-to-dismiss': {
          const box = (await surface.boundingBox())!;
          const x = box.x + box.width / 2;
          const y = box.y + 12;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x, y + Math.min(200, box.height / 2), { steps: 6 });
          await page.mouse.up();
          await expect(viewer).toBeHidden();
          break;
        }
      }
      if (await viewer.isVisible()) await close.click();
      await expect(viewer).toBeHidden();
      await expect(page).toHaveURL('/c/' + SESSION_A);
      await expect(thumbnail).toBeVisible();
    });
  }
}
