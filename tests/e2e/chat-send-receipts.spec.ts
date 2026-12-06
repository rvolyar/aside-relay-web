import { expect, SESSION_A, test } from './fixture';

test.use({ reducedMotion: 'reduce', serviceWorkers: 'block' });

test('changing the access token discards an old delivery receipt without restoring its text', async ({ page, mockAside, isMobile }) => {
  mockAside.tabs = [];
  mockAside.pauseRuns = true;
  mockAside.failNextSend = true;
  await page.goto('/c/' + SESSION_A);
  await expect(page.getByText('Hello from the assistant.')).toBeVisible();
  await expect.poll(() => mockAside.socketConnections).toBe(1);
  const draft = page.locator('#draft');
  await draft.fill('Private text from the old pairing');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  if (isMobile) await send.tap();
  else await send.click();
  await expect.poll(() => mockAside.socketMessages.some(frame => frame.op === 'continue')).toBe(true);
  try {
    const drawer = page.getByRole('button', { name: 'Open conversations' });
    if (await drawer.isVisible()) await drawer.click();
    await page.getByRole('complementary', { name: 'Conversations' }).getByRole('button', { name: /^Settings/ }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('textbox', { name: 'Access token', exact: true }).fill('synthetic-other-pairing');
    await settings.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByText('Access token saved.', { exact: true })).toBeVisible();
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(settings).toBeHidden();
  } finally {
    mockAside.releaseRun();
  }
  await expect.poll(() => mockAside.failNextSend).toBe(false);
  await expect(draft).toHaveValue('');
  await expect(page.getByText('Private text from the old pairing', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('asideRelayDrafts') ?? '')).not.toContain('Private text from the old pairing');
});

test('leaving incognito discards its pending text and leaves the regular new-chat draft intact', async ({ page, mockAside, isMobile }) => {
  mockAside.tabs = [];
  mockAside.pauseRuns = true;
  mockAside.failNextSend = true;
  await page.goto('/c/' + SESSION_A);
  await expect(page.getByText('Hello from the assistant.')).toBeVisible();
  await expect.poll(() => mockAside.socketConnections).toBe(1);
  const draft = page.locator('#draft');
  const create = page.locator('#header').getByRole('button', { name: 'New chat', exact: true });
  await create.click();
  await draft.fill('Separate regular draft');
  await draft.blur();
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('complementary', { name: 'Conversations' }).getByRole('button', { name: 'New incognito chat' }).click();
  await expect(draft).toHaveValue('');
  await draft.fill('Incognito delivery stays private');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  if (isMobile) await send.tap();
  else await send.click();
  await expect.poll(() => mockAside.socketMessages.some(frame => frame.op === 'run' && frame.mode === 'incognito')).toBe(true);
  try {
    await create.click();
    await expect(draft).toHaveValue('Separate regular draft');
  } finally {
    mockAside.releaseRun();
  }
  await expect.poll(() => mockAside.failNextSend).toBe(false);
  await expect(draft).toHaveValue('Separate regular draft');
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('complementary', { name: 'Conversations' }).getByRole('button', { name: 'New incognito chat' }).click();
  await expect(draft).toHaveValue('');
  expect(await page.evaluate(() => sessionStorage.getItem('asideRelayDrafts') ?? '')).not.toContain('Incognito delivery stays private');
});
