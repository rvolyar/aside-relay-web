import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, SESSION_A, SESSION_B, test } from './fixture';

async function switchTo(page: Page, title: string) {
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('complementary', { name: 'Conversations' })
    .getByRole('button', { name: new RegExp('^' + title) }).click();
}

function delta(sessionId: string, revision: number, text: string) {
  return { op: 'msg.delta', sessionId, runId: 'run-' + sessionId, streamId: 'stream-' + sessionId,
    responseId: 'reply-' + sessionId, revision, text, done: false };
}

test('switching between two active chats replays their existing streams and commits the answer once', async ({ page, mockAside }) => {
  const alphaFirst = 'Alpha is composing its first paragraph.';
  const alphaReplay = 'Alpha has progressed while it was closed.';
  const alphaNext = 'Alpha is still streaming after the switch.';
  const bravoFirst = 'Bravo is composing a different answer.';
  const bravoReplay = 'Bravo has also made progress.';
  const finalAnswer = 'Alpha has finished its response.';
  const snapshots = new Map([
    [SESSION_A, delta(SESSION_A, 1, alphaFirst)],
    [SESSION_B, delta(SESSION_B, 1, bravoFirst)],
  ]);
  let socket: WebSocketRoute | undefined;
  for (const id of [SESSION_A, SESSION_B]) {
    mockAside.running.add(id);
    await page.route('**/api/sessions/' + id + '/messages?*', route => route.fulfill({ json: {
      sessionId: id, messages: [{ seq: 0, role: 'user', blocks: [{ type: 'text', text: 'Prompt for ' + id }] }],
      offset: 840, nextSeq: 1, running: true, cacheable: true,
    } }));
  }
  await page.routeWebSocket('**/ws', connection => {
    socket = connection;
    connection.send(JSON.stringify({ op: 'hello', running: [SESSION_A, SESSION_B] }));
    connection.onMessage(raw => {
      const command = JSON.parse(String(raw));
      if (command.op === 'ping') connection.send(JSON.stringify({ op: 'pong' }));
      if (command.op !== 'sub') return;
      const current = snapshots.get(command.sessionId);
      if (current) connection.send(JSON.stringify(current));
    });
  });

  await page.goto('/c/' + SESSION_A);
  await expect(page.getByText(alphaFirst, { exact: true })).toBeVisible();
  await switchTo(page, 'Bravo conversation');
  await expect(page.getByText(bravoFirst, { exact: true })).toBeVisible();
  await expect(page.getByText(alphaFirst, { exact: true })).toHaveCount(0);
  snapshots.set(SESSION_A, delta(SESSION_A, 2, alphaReplay));

  await switchTo(page, 'Alpha conversation');
  await expect(page.getByText(alphaReplay, { exact: true })).toBeVisible({ timeout: 2_000 });
  await expect(page.getByText(bravoFirst, { exact: true })).toHaveCount(0);
  socket!.send(JSON.stringify(delta(SESSION_A, 3, alphaNext)));
  await expect(page.getByText(alphaNext, { exact: true })).toBeVisible();

  snapshots.set(SESSION_A, delta(SESSION_A, 3, alphaNext));
  snapshots.set(SESSION_B, delta(SESSION_B, 2, bravoReplay));
  await switchTo(page, 'Bravo conversation');
  await expect(page.getByText(bravoReplay, { exact: true })).toBeVisible();
  await switchTo(page, 'Alpha conversation');
  await expect(page.getByText(alphaNext, { exact: true })).toBeVisible();
  await expect(page.getByText(bravoReplay, { exact: true })).toHaveCount(0);

  socket!.send(JSON.stringify({ op: 'msg', sessionId: SESSION_A, message: {
    seq: 1, role: 'assistant', responseId: 'reply-' + SESSION_A, blocks: [{ type: 'text', text: finalAnswer }],
  } }));
  await expect(page.getByText(finalAnswer, { exact: true })).toHaveCount(1);
  await expect(page.getByText(alphaNext, { exact: true })).toHaveCount(0);
  socket!.send(JSON.stringify(delta(SESSION_A, 4, 'Late replay after the answer was committed.')));
  await expect(page.getByText('Late replay after the answer was committed.')).toHaveCount(0);
  await expect(page.getByText(finalAnswer, { exact: true })).toBeVisible();
});
