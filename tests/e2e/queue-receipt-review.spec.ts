import type { Page } from '@playwright/test';
import { expect, SESSION_A, SESSION_B, test } from './fixture';

async function sidebar(page: Page) {
  const open = page.getByRole('button', { name: 'Open conversations' });
  if (await open.isVisible()) await open.click();
  return page.getByRole('complementary', { name: 'Conversations' });
}

for (const response of ['failed', 'accepted'] as const) {
  test(`a ${response} queue acknowledgement after navigation keeps the correct draft and identity`, async ({ page, mockAside, isMobile }) => {
    const message = 'Locally simulated queued request';
    mockAside.tabs = [];
    mockAside.running.add(SESSION_A);
    mockAside.running.add(SESSION_B);
    mockAside.allowConsoleError(/\b503\b/);
    let release = () => {};
    const delay = new Promise<void>(resolve => { release = resolve; });
    const received = new Map<string, string[]>([[SESSION_A, []], [SESSION_B, []]]);
    const path = (sessionId: string) => '/api/sessions/' + sessionId + '/followups';
    await page.route(url => [SESSION_A, SESSION_B].some(id => url.pathname === path(id)), async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      const id = new URL(route.request().url()).pathname.split('/')[3];
      const body = route.request().postDataJSON() as { id: string; prompt: string };
      const receipts = received.get(id)!;
      receipts.push(body.id);
      const rows = mockAside.followups.get(id)!;
      if (!rows.some(row => row.id === body.id)) {
        rows.push({ id: body.id, prompt: body.prompt, status: 'queued', attachments: [] });
      }
      if (id === SESSION_A && receipts.length === 1) await delay;
      if (response === 'failed' && receipts.length === 1) {
        return route.fulfill({ status: 503, json: { detail: 'Synthetic lost acknowledgement after commit.' } });
      }
      return route.fulfill({ json: { items: rows, isPaused: false } });
    });
    await page.goto('/c/' + SESSION_A);
    await expect(page.getByRole('status', { name: 'Working' })).toBeVisible();
    const queue = page.getByRole('button', { name: 'Queue message', exact: true });
    const draft = page.locator('#draft');
    const submit = () => isMobile ? queue.tap() : queue.click();
    async function select(name: RegExp, id: string) {
      await (await sidebar(page)).getByRole('button', { name }).click();
      await expect(page).toHaveURL('/c/' + id);
    }

    await draft.fill(message);
    await submit();
    try {
      await expect.poll(() => received.get(SESSION_A)!.length).toBe(1);
      await select(/^Bravo conversation/, SESSION_B);
      await expect(draft).toHaveValue('');
    } finally {
      release();
    }
    if (response === 'failed') {
      // Another failed action with identical text in Bravo must not overwrite Alpha's retry ID.
      await draft.fill(message);
      await submit();
      await expect.poll(() => received.get(SESSION_B)!.length).toBe(1);
      await expect(draft).toHaveValue(message);
    } else {
      await draft.fill('Meanwhile in Bravo');
      await draft.blur();
    }

    await select(/^Alpha conversation/, SESSION_A);
    await expect(draft).toHaveValue(response === 'failed' ? message : '');
    const alpha = received.get(SESSION_A)!;
    if (response === 'failed') {
      await submit();
      await expect.poll(() => alpha.length).toBe(2);
      expect(alpha[1]).toBe(alpha[0]);
    } else {
      expect(alpha).toHaveLength(1);
    }
    expect(mockAside.followups.get(SESSION_A)?.filter(row => row.prompt === message)).toHaveLength(1);

    await select(/^Bravo conversation/, SESSION_B);
    if (response === 'failed') {
      await expect(draft).toHaveValue(message);
      await submit();
      const bravo = received.get(SESSION_B)!;
      await expect.poll(() => bravo.length).toBe(2);
      expect(bravo[1]).toBe(bravo[0]);
      expect(bravo[0]).not.toBe(alpha[0]);
      expect(mockAside.followups.get(SESSION_B)?.filter(row => row.prompt === message)).toHaveLength(1);
    } else {
      await expect(draft).toHaveValue('Meanwhile in Bravo');
    }
  });
}

test('changing access token discards stale queue failure without restoring the draft', async ({ page, mockAside }) => {
  const message = 'Locally simulated old queue draft';
  mockAside.tabs = [];
  mockAside.running.add(SESSION_A);
  let release = () => {};
  const delay = new Promise<void>(resolve => { release = resolve; });
  let arrived = false;
  const path = '/api/sessions/' + SESSION_A + '/followups';
  mockAside.allowConsoleError(/\b503\b/);
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    arrived = true;
    await delay;
    await route.fulfill({ status: 503, json: { detail: 'Synthetic temporary queue error' } }).catch(() => {});
  });
  await page.goto('/c/' + SESSION_A);
  await expect(page.getByRole('status', { name: 'Working' })).toBeVisible();
  const draft = page.locator('#draft');
  await draft.fill(message);
  await page.getByRole('button', { name: 'Queue message', exact: true }).click();
  try {
    await expect.poll(() => arrived).toBe(true);
    await (await sidebar(page)).getByRole('button', { name: /^Settings/ }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await settings.getByRole('textbox', { name: 'Access token', exact: true }).fill('synthetic-second-pairing');
    await settings.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByText('Access token saved.', { exact: true })).toBeVisible();
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(settings).toBeHidden();
  } finally {
    release();
  }
  await expect(draft).toHaveValue('');
  expect(await page.evaluate(() => sessionStorage.getItem('asideRelayDrafts') ?? '')).not.toContain(message);
});
