import { test, expect, SESSION_A, SESSION_B } from './fixture';

test.use({ serviceWorkers: 'block' });

// Cache tests exercise idle warmups. These cases load whole documents to verify draft storage.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } }));
});

test('reload and navigation keep separate drafts for each conversation', async ({ page }) => {
  const composer = page.getByRole('textbox', { name: 'Message' });
  await page.goto(`/c/${SESSION_A}`);
  await composer.fill('Unsent Alpha draft');
  await page.waitForLoadState('networkidle');
  await page.goto(`/c/${SESSION_B}`);
  await expect(composer).toHaveValue('');
  await composer.fill('Unsent Bravo draft');
  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(composer).toHaveValue('Unsent Bravo draft');
  await page.waitForLoadState('networkidle');
  await page.goto(`/c/${SESSION_A}`);
  await expect(composer).toHaveValue('Unsent Alpha draft');
});

test('an accepted message stays cleared after reload', async ({ page, mockAside }, testInfo) => {
  await page.goto(`/c/${SESSION_A}`);
  await expect.poll(() => mockAside.socketMessages.some(message => message.op === 'sub')).toBe(true);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Send this text');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  if (testInfo.project.name === 'mobile-webkit') await send.tap();
  else await send.click();
  await expect(page.getByRole('article', { name: 'Response' }).last()).toContainText('Streamed assistant reply.');
  await page.reload();
  await expect(page.getByRole('article', { name: 'Response' }).last()).toContainText('Streamed assistant reply.');
  await expect(composer).toHaveValue('');
});

test('an unsent new chat survives reload and an incognito draft stays in memory', async ({ page }, testInfo) => {
  await page.goto('/');
  const composer = page.getByRole('textbox', { name: 'Message' });
  const showDrawer = async () => {
    if (testInfo.project.name === 'mobile-webkit') {
      await page.getByRole('button', { name: 'Open conversations' }).click();
    }
  };
  await expect(composer).toBeEnabled();
  await showDrawer();
  const conversations = page.getByRole('complementary', { name: 'Conversations' });
  await conversations.getByRole('button', { name: 'New chat', exact: true }).click();
  await composer.fill('New conversation draft');
  await page.reload();
  await expect(composer).toHaveValue('New conversation draft');
  await showDrawer();
  await conversations.getByRole('button', { name: 'New incognito chat' }).click();
  await expect(composer).toHaveValue('');
  await composer.fill('Incognito draft');
  await page.reload();
  await expect(composer).toHaveValue('New conversation draft');
});
