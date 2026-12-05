import { expect, SESSION_A, test } from './fixture';

test('the iPhone Send trial is opt-in and submits one touch tap with the draft focused', async ({ page, isMobile, mockAside }) => {
  test.skip(!isMobile, 'The trial targets iPhone touch input.');
  await page.goto('/settings');
  const toggle = page.getByRole('switch', { name: 'Send haptics (trial)' });
  await expect(toggle).not.toBeChecked();
  await toggle.tap();
  await expect(toggle).toBeChecked();
  await page.reload();
  await expect(toggle).toBeChecked();

  await page.goto(`/c/${SESSION_A}`);
  const draft = page.getByRole('textbox', { name: 'Message' });
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  const target = page.locator('#composer input[type="checkbox"][switch]');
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

test('the original Send button works by keyboard when the iPhone trial is on', async ({ page, isMobile, mockAside }) => {
  test.skip(!isMobile, 'The trial targets iPhone touch input.');
  await page.addInitScript(() => localStorage.setItem('asideRelaySendHaptics', 'on'));
  await page.goto(`/c/${SESSION_A}`);
  await page.getByRole('textbox', { name: 'Message' }).fill('Keyboard Send still works');
  await expect(page.locator('#composer input[type="checkbox"][switch]')).toBeVisible();
  await page.getByRole('button', { name: 'Send message', exact: true }).press('Enter');
  await expect(page.getByText('Streamed assistant reply.')).toBeVisible();
  expect(mockAside.socketMessages.filter(message => message.op === 'continue')).toHaveLength(1);
});
