import type { Locator, Page } from '@playwright/test';
import { expect, NEW_SESSION, SESSION_A, SESSION_B, test } from './fixture';

type Swipe = { origin: 'left' | 'right' | 'middle'; dx: number; dy?: number };

async function swipe(target: Locator, gesture: Swipe) {
  return target.evaluate((element, { origin, dx, dy = 0 }) => {
    const x = origin === 'left' ? 3 : origin === 'right' ? window.innerWidth - 3 : window.innerWidth / 2;
    const start = { identifier: 0, clientX: x, clientY: element.getBoundingClientRect().top + 60 };
    const end = { ...start, clientX: start.clientX + dx, clientY: start.clientY + dy };

    // Model Relay's event policy. The native iOS history gesture lives outside the page.
    function dispatch(type: string, touch: typeof start, touches = [touch]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: [touch] } });
      return !element.dispatchEvent(event);
    }

    dispatch('touchstart', start);
    const movePrevented = dispatch('touchmove', end);
    dispatch('touchend', end, []);
    return movePrevented;
  }, gesture);
}

async function openInitialChat(page: Page) {
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('article', { name: 'Response' })).toBeVisible();
}

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-webkit', 'iPhone edge gesture policy');
});

test('the installed iPhone app keeps one history entry and lets the left edge open the drawer', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
  await openInitialChat(page);
  const originalHistoryLength = await page.evaluate(() => history.length);
  const chat = page.locator('#chatScroll');
  const drawer = page.getByRole('dialog', { name: 'Conversation menu' });

  expect(await swipe(chat, { origin: 'middle', dx: 3, dy: -95 })).toBe(false);
  await swipe(chat, { origin: 'right', dx: -110 });
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(`/c/${SESSION_A}`);

  await swipe(chat, { origin: 'left', dx: 110 });
  await expect(drawer).toBeVisible();
  await drawer.getByRole('button', { name: /^Bravo conversation/ }).tap();
  await expect(page).toHaveURL(`/c/${SESSION_B}`);
  await expect(page.getByText('I am waiting for approval.')).toBeVisible();
  expect(await page.evaluate(() => history.length)).toBe(originalHistoryLength);

  await page.getByRole('button', { name: 'Open conversations' }).tap();
  await drawer.getByRole('button', { name: /^Settings/ }).tap();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(settings).toBeVisible();
  await expect(page).toHaveURL('/settings');
  expect(await page.evaluate(() => history.length)).toBe(originalHistoryLength);

  await settings.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(settings).toBeHidden();
  await expect(page).toHaveURL(`/c/${SESSION_B}`);
  expect(await page.evaluate(() => history.length)).toBe(originalHistoryLength);

  await page.getByRole('button', { name: 'New chat', exact: true }).tap();
  await expect(page).toHaveURL('/');
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Check the new conversation route.');
  await page.getByRole('button', { name: 'Send message', exact: true }).tap();
  await expect(page).toHaveURL(`/c/${NEW_SESSION}`);
  expect(await page.evaluate(() => history.length)).toBe(originalHistoryLength);
});

test('Safari tabs reserve the physical edge for native navigation and open the drawer with an inward swipe', async ({ page }) => {
  await openInitialChat(page);
  const chat = page.locator('#chatScroll');
  const drawer = page.getByRole('dialog', { name: 'Conversation menu' });

  expect(await swipe(chat, { origin: 'left', dx: 110 })).toBe(false);
  await expect(drawer).toHaveCount(0);
  await swipe(chat, { origin: 'middle', dx: 110 });
  await expect(drawer).toBeVisible();

  await swipe(drawer.locator('[data-dialog-surface]'), { origin: 'middle', dx: -110 });
  await expect(drawer).toHaveCount(0);

  await page.getByRole('button', { name: 'Open conversations' }).tap();
  await drawer.getByRole('button', { name: /^Settings/ }).tap();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(settings).toBeVisible();

  await page.goBack();
  await expect(settings).toBeHidden();
  await expect(page).toHaveURL(`/c/${SESSION_A}`);
  await page.goForward();
  await expect(settings).toBeVisible();
  await expect(page).toHaveURL('/settings');
});
