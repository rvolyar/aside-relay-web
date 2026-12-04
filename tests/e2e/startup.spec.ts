import { expect, test } from './fixture';

test('the composer can become ready before a cold font stylesheet arrives', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('asideRelayAppearance', JSON.stringify({ uiFont: 'wanted-sans' })));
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

test('the system font starts without downloading a UI or content font', async ({ page, mockAside }) => {
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  await expect(page.locator('html')).toHaveAttribute('data-font-stylesheets', '[]');
  expect(mockAside.calls.filter(call => call.path.startsWith('/api/font/'))).toEqual([]);
});
