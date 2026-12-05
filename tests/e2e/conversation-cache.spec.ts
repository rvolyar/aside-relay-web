import type { Page } from '@playwright/test';
import { expect, SESSION_A, SESSION_B, test } from './fixture';

const alpha = 'Latest reply in Alpha';
const bravo = 'Latest reply in Bravo';
const needle = (id: string) => '**/api/sessions/' + id + '/messages?*';

function message(seq: number, text: string) {
  return { seq, role: 'assistant', blocks: [{ type: 'text', text }], ts: 1780000000000 + seq };
}

function history(id: string, text: string, cacheable = true) {
  return { sessionId: id, messages: [message(7, text)], hasOlder: false, offset: 655, nextSeq: 8, running: false, cacheable };
}

function gate() {
  let release = () => {};
  return { wait: new Promise<void>(resolve => { release = resolve; }), release };
}

async function openChat(page: Page, title: string) {
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('complementary', { name: 'Conversations' }).getByRole('button', { name: new RegExp('^' + title) }).click();
}

test('conversation speed: a viewed chat renders before the next history response', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } }));
  const release = gate();
  let alphaRequests = 0;
  await page.route(needle(SESSION_A), async route => {
    if (++alphaRequests > 1) await release.wait;
    await route.fulfill({ json: history(SESSION_A, alpha) });
  });
  await page.route(needle(SESSION_B), route => route.fulfill({ json: history(SESSION_B, bravo) }));

  try {
    await page.goto('/c/' + SESSION_A);
    await expect(page.getByText(alpha)).toBeVisible();
    await openChat(page, 'Bravo conversation');
    await expect(page.getByText(bravo)).toBeVisible();
    await openChat(page, 'Alpha conversation');
    await expect(page.getByText(alpha)).toBeVisible({ timeout: 1_250 });
    await expect(page.getByText(bravo)).toHaveCount(0);
    await expect.poll(() => alphaRequests).toBe(2);
  } finally {
    release.release();
  }
});

test('conversation speed: idle preload makes the first likely chat visible during revalidation', async ({ page }) => {
  const release = gate();
  let bravoRequests = 0;
  let warmLimit: number | undefined;
  await page.route(needle(SESSION_A), route => route.fulfill({ json: history(SESSION_A, alpha) }));
  await page.route(needle(SESSION_B), async route => {
    if (++bravoRequests > 1) await release.wait;
    else warmLimit = Number(new URL(route.request().url()).searchParams.get('tail'));
    await route.fulfill({ json: history(SESSION_B, bravo) });
  });

  try {
    await page.goto('/c/' + SESSION_A);
    await expect(page.getByText(alpha)).toBeVisible();
    await expect.poll(() => bravoRequests, { timeout: 2_500 }).toBe(1);
    expect(warmLimit).toBeGreaterThan(0);
    expect(warmLimit).toBeLessThanOrEqual(60);
    await expect(page).toHaveURL('/c/' + SESSION_A);
    await openChat(page, 'Bravo conversation');
    await expect(page.getByText(bravo)).toBeVisible({ timeout: 1_250 });
    await expect(page.getByText(alpha)).toHaveCount(0);
  } finally {
    release.release();
  }
});
