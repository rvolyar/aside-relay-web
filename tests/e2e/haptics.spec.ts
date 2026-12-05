import { expect, SESSION_A, test } from './fixture';

test('iPhone haptics are opt-in and Send submits exactly once with the draft focused', async ({ page, isMobile, mockAside }) => {
  test.skip(!isMobile, 'The trial targets iPhone touch input.');
  await page.goto('/settings');
  const toggle = page.getByRole('switch', { name: 'Haptic feedback' });
  await expect(toggle).not.toBeChecked();
  await toggle.tap();
  await expect(toggle).toBeChecked();
  await page.reload();
  await expect(toggle).toBeChecked();

  await page.goto(`/c/${SESSION_A}`);
  const draft = page.getByRole('textbox', { name: 'Message' });
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  const target = page.locator('#send + input[data-haptic-target]');
  await expect(target).toHaveCount(0);
  await draft.fill('One send with the keyboard open');
  await expect(draft).toBeFocused();
  await expect(send).toBeEnabled();
  await expect(target).toBeVisible();
  await expect(target).toHaveAttribute('aria-hidden', 'true');
  expect(await target.evaluate(element => getComputedStyle(element).appearance)).toBe('auto');

  await target.evaluate(element => {
    const control = element as HTMLInputElement;
    const touch = { identifier: 1, clientX: 10, clientY: 10 };
    const dispatch = (type: string, active: typeof touch[], changed = active) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperties(event, { touches: { value: active }, changedTouches: { value: changed } });
      control.dispatchEvent(event);
    };
    dispatch('touchstart', [touch]);
    dispatch('touchmove', [{ ...touch, clientY: 50 }]);
    dispatch('touchend', [], [touch]);
    control.click();
  });
  await expect(draft).toHaveValue('One send with the keyboard open');
  await target.tap();
  await expect(draft).toHaveValue('');
  await expect(page.getByText('Streamed assistant reply.')).toBeVisible();
  expect(mockAside.socketMessages.filter(message => message.op === 'continue')).toHaveLength(1);
  expect(mockAside.socketMessages.filter(message => message.op === 'abort')).toHaveLength(0);
});

test('Send works by keyboard with haptics enabled', async ({ page, isMobile, mockAside }) => {
  test.skip(!isMobile, 'The trial targets iPhone touch input.');
  await page.addInitScript(() => localStorage.setItem('asideRelaySendHaptics', 'on'));
  await page.goto(`/c/${SESSION_A}`);
  await page.getByRole('textbox', { name: 'Message' }).fill('Keyboard Send still works');
  await expect(page.locator('#send + input[data-haptic-target]')).toBeVisible();
  await page.getByRole('button', { name: 'Send message', exact: true }).press('Enter');
  await expect(page.getByText('Streamed assistant reply.')).toBeVisible();
  expect(mockAside.socketMessages.filter(message => message.op === 'continue')).toHaveLength(1);
});

test('tactile navigation works across the sidebar, composer, browser and activity', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Haptics use the native iPhone switch.');
  let historyLoads = 0;
  await page.route('**/api/native/browser/library?*', route => {
    if (new URL(route.request().url()).searchParams.get('kind') === 'history') historyLoads += 1;
    return route.fulfill({ json: { items: [] } });
  });
  await page.addInitScript(() => {
    if (!localStorage.getItem('asideRelaySendHaptics')) localStorage.setItem('asideRelaySendHaptics', 'on');
  });

  // The old Send trial key also enables every new touch target.
  await page.goto(`/c/${SESSION_A}`);
  const tap = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' })
    .locator('xpath=following-sibling::input[@data-haptic-target]').tap();

  await tap('Open conversations');
  const drawer = page.getByRole('dialog', { name: 'Conversation menu' });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('button', { name: /^Alpha conversation/ })).toBeVisible();
  await tap('Close conversations');
  await expect(drawer).toBeHidden();

  await tap('Details');
  const details = page.getByRole('dialog', { name: 'Session details' });
  await expect(details).toContainText('Two files changed.');
  await details.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(details).toBeHidden();

  await tap('Open conversations');
  await tap('Add context');
  const attachment = page.getByRole('dialog', { name: 'Add to message' });
  await expect(attachment.getByRole('button', { name: 'Upload folder' })).toBeVisible();
  await expect(drawer).toBeHidden();
  await attachment.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(attachment).toBeHidden();

  await tap('Open conversations');
  await tap('Browser');
  const browser = page.getByRole('dialog', { name: 'Browser', exact: true });
  await expect(browser).toBeVisible();
  await tap('History');
  await expect(browser.getByPlaceholder('Search history')).toBeVisible();
  await expect.poll(() => historyLoads).toBe(1);
  await tap('Close browser');
  await expect(browser).toBeHidden();

  await tap('New chat');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('button', { name: 'Open browser', exact: true })).toBeHidden();
  await tap(/^Choose model/);
  const models = page.getByRole('dialog', { name: 'Models' });
  await expect(models).toBeVisible();
  await models.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(models).toBeHidden();

  await tap('Open conversations');
  await tap(/^Settings/);
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const toggle = settings.getByRole('switch', { name: 'Haptic feedback' });
  await expect(toggle).toBeChecked();
  await toggle.tap();
  await expect(toggle).not.toBeChecked();
  await expect(page.locator('[data-haptic-target]')).toHaveCount(0);
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await settings.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(settings).toBeHidden();
  await page.getByRole('button', { name: 'Open conversations' }).tap();
  await expect(drawer).toBeVisible();
});

test('desktop leaves haptics out even with a persisted phone preference', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The unsupported desktop path.');
  await page.addInitScript(() => localStorage.setItem('asideRelaySendHaptics', 'on'));
  await page.goto('/settings');
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('switch', { name: 'Haptic feedback' })).toHaveCount(0);
  await expect(page.locator('[data-haptic-target]')).toHaveCount(0);
});
