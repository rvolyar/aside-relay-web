import { SESSION_A, expect, test } from './fixture';

test('Liquid Glass is opt-in, reaches the chat and panels, and keeps the draft in place', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  const glassDownloads: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.includes('/assets/LiquidGlassEffect-')) glassDownloads.push(request.url());
  });
  await page.goto(`/c/${SESSION_A}`);
  const root = page.locator('html');
  const draft = page.getByRole('textbox', { name: 'Message' });
  await expect(draft).toBeEnabled();
  await expect(root).not.toHaveAttribute('data-liquid-glass');
  await expect(page.locator('.relay-glass-layer')).toHaveCount(0);
  expect(glassDownloads).toHaveLength(0);
  await draft.fill('Keep this draft while changing the material.');
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: /Settings/ }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const toggle = settings.getByRole('switch', { name: 'Liquid Glass' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(root).toHaveAttribute('data-liquid-glass', '');
  await expect(settings).toHaveAttribute('data-relay-material', 'panel');
  const layer = page.locator('#composer .relay-glass-layer.lg-glass');
  await expect(layer).toHaveCount(1);
  await expect(layer).toHaveCSS('pointer-events', 'none');
  expect(glassDownloads).toHaveLength(1);
  await settings.getByRole('switch', { name: 'Dark mode' }).click();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(root).toHaveAttribute('data-liquid-glass', '');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(draft).toHaveValue('Keep this draft while changing the material.');

  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('button', { name: /Settings/ }).click();
  await toggle.click();
  await expect(root).not.toHaveAttribute('data-liquid-glass');
  await expect(layer).toHaveCount(0);
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
});
