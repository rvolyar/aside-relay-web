import type { Page } from '@playwright/test';
import { expect, SESSION_A, SESSION_B, test } from './fixture';

function message(seq: number, text: string) {
  return { seq, role: 'assistant', blocks: [{ type: 'text', text }], ts: 1780000000000 + seq };
}

function pageOf(id: string, seq: number, text: string, extra = {}) {
  return { sessionId: id, messages: [message(seq, text)], nextSeq: seq + 1, offset: 900 + seq, running: false, cacheable: true, ...extra };
}

function gate() {
  let release = () => {};
  return { wait: new Promise<void>(resolve => { release = resolve; }), release };
}

async function selectChat(page: Page, label: string) {
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('complementary', { name: 'Conversations' }).getByRole('button', { name: new RegExp('^' + label) }).click();
}

function historyRoute(session: string) {
  return '**/api/sessions/' + session + '/messages?*';
}

test('opening an in-flight preload joins it once, then replays the next message from its snapshot', async ({ page }) => {
  const pending = gate();
  const subscriptions: Record<string, unknown>[] = [];
  let initialRequests = 0;
  await page.route(historyRoute(SESSION_A), route => route.fulfill({ json: pageOf(SESSION_A, 2, 'Alpha ready') }));
  await page.route(historyRoute(SESSION_B), async route => {
    if (new URL(route.request().url()).searchParams.has('before')) {
      await route.fulfill({ json: pageOf(SESSION_B, 4, 'Older Bravo message') });
      return;
    }
    initialRequests += 1;
    await pending.wait;
    await route.fulfill({ json: pageOf(SESSION_B, 8, 'Preloaded Bravo message', { hasOlder: true }) });
  });
  await page.routeWebSocket('**/ws', socket => {
    socket.send(JSON.stringify({ op: 'hello', running: [] }));
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.op === 'ping') socket.send(JSON.stringify({ op: 'pong' }));
      if (frame.op === 'sub' && frame.sessionId === SESSION_B) {
        subscriptions.push(frame);
        socket.send(JSON.stringify({ op: 'msg', sessionId: SESSION_B, message: message(9, 'Live Bravo message') }));
      }
    });
  });

  try {
    await page.goto('/c/' + SESSION_A);
    await expect(page.getByText('Alpha ready')).toBeVisible();
    await expect.poll(() => initialRequests).toBe(1);
    await selectChat(page, 'Bravo conversation');
    expect(initialRequests).toBe(1);
    pending.release();
    await expect(page.getByText('Live Bravo message', { exact: true })).toHaveCount(1);
    await expect(page.getByText('Live Bravo message')).toBeVisible();
    expect(subscriptions[0]).toMatchObject({ fromSeq: 9, fromOffset: 908 });
    expect(initialRequests).toBe(1);
    const older = page.getByRole('button', { name: 'Load older messages' });
    await older.click();
    await expect(page.getByText('Older Bravo message')).toBeVisible();
  } finally {
    pending.release();
  }
});

test('cached conversation disappears when authoritative history says it is gone', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } }));
  const pending = gate();
  let alphaRequests = 0;
  await page.route(historyRoute(SESSION_A), async route => {
    if (++alphaRequests === 1) {
      await route.fulfill({ json: pageOf(SESSION_A, 0, 'Alpha before deletion') });
      return;
    }
    await pending.wait;
    await route.fulfill({ json: { sessionId: SESSION_A, messages: [], offset: 0, nextSeq: 0, running: false, cacheable: false } });
  });
  await page.route(historyRoute(SESSION_B), route => route.fulfill({ json: pageOf(SESSION_B, 0, 'Bravo ready') }));
  try {
    await page.goto('/c/' + SESSION_A);
    await expect(page.getByText('Alpha before deletion')).toBeVisible();
    await selectChat(page, 'Bravo conversation');
    await expect(page.getByText('Bravo ready')).toBeVisible();
    await selectChat(page, 'Alpha conversation');
    await expect(page.getByText('Alpha before deletion')).toBeVisible();
    await page.getByRole('textbox', { name: 'Message' }).fill('I can type while it checks.');
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
    pending.release();
    await expect(page.getByText('Alpha before deletion')).toHaveCount(0);
    await expect(page.getByText('That conversation is no longer available.')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
  } finally {
    pending.release();
  }
});

test('incognito history is neither preloaded nor displayed from cache on a revisit', async ({ page, mockAside }) => {
  const privateChat = mockAside.sessions.find(session => session.id === SESSION_B)!;
  Object.assign(privateChat, { incognito: true });
  let privateRequests = 0;
  const pending = gate();
  await page.route(historyRoute(SESSION_A), route => route.fulfill({ json: pageOf(SESSION_A, 0, 'Alpha ready') }));
  await page.route(historyRoute(SESSION_B), async route => {
    if (++privateRequests > 1) await pending.wait;
    await route.fulfill({ json: pageOf(SESSION_B, 0, 'Private Bravo', { cacheable: false }) });
  });
  try {
    await page.goto('/c/' + SESSION_A);
    await expect(page.getByText('Alpha ready')).toBeVisible();
    await expect.poll(() => mockAside.calls.some(call => call.path.includes('/messages?tail=48'))).toBe(true);
    expect(privateRequests).toBe(0);
    await selectChat(page, 'Bravo conversation');
    await expect(page.getByText('Private Bravo')).toBeVisible();
    await selectChat(page, 'Alpha conversation');
    await expect(page.getByText('Alpha ready')).toBeVisible();
    await selectChat(page, 'Bravo conversation');
    await expect.poll(() => privateRequests).toBe(2);
    await expect(page.getByText('Private Bravo')).toHaveCount(0);
    pending.release();
    await expect(page.getByText('Private Bravo')).toBeVisible();
  } finally {
    pending.release();
  }
});
