import { expect, test } from './fixture';

test('the composer can become ready before a cold font stylesheet arrives', async ({ page }) => {
  let releaseFont!: () => void;
  const fontResponse = new Promise<void>(resolve => { releaseFont = resolve; });
  await page.route('**/api/font/css/wanted-sans', async route => {
    await fontResponse;
    await route.fulfill({ contentType: 'text/css', body: '' });
  });

  try {
    const requestedFont = page.waitForRequest('**/api/font/css/wanted-sans');
    await page.goto('/', { waitUntil: 'commit' });
    await requestedFont;
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  } finally {
    releaseFont();
  }
});
