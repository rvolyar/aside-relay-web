import type { WebSocketRoute } from '@playwright/test';
import { SESSION_A, expect, test } from './fixture';

test('boot subscribes from its first history snapshot and reconnects with a new one', async ({ page }) => {
  const sockets: WebSocketRoute[] = [];
  const subscriptions: Record<string, unknown>[] = [];
  let historyFetches = 0;
  const message = (seq: number, text: string) => ({
    seq, role: 'assistant', blocks: [{ type: 'text', text }], ts: 1780000000000 + seq,
  });
  await page.route('**/api/sessions/' + SESSION_A + '/messages?*', async route => {
    historyFetches += 1;
    const messages = [message(0, 'The last persisted reply')];
    if (sockets.length > 1) messages.push(message(1, 'Recovered after reconnect'));
    await route.fulfill({ json: {
      sessionId: SESSION_A, messages, offset: 640 * messages.length, nextSeq: messages.length, running: false,
    } });
  });
  await page.routeWebSocket('**/ws', socket => {
    sockets.push(socket);
    const connectionNumber = sockets.length;
    socket.send(JSON.stringify({ op: 'hello', running: [] }));
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Record<string, unknown>;
      if (frame.op === 'ping') socket.send(JSON.stringify({ op: 'pong' }));
      if (frame.op !== 'sub') return;
      subscriptions.push(frame);
      if (connectionNumber === 1) {
        socket.send(JSON.stringify({ op: 'msg', sessionId: SESSION_A, message: message(1, 'Replayed between HTTP and WebSocket') }));
      }
    });
  });

  await page.goto('/c/' + SESSION_A);
  await expect(page.getByText('Replayed between HTTP and WebSocket')).toBeVisible();
  expect(historyFetches).toBe(1);
  expect(subscriptions[0]).toMatchObject({ op: 'sub', sessionId: SESSION_A, fromSeq: 1, fromOffset: 640 });

  await sockets[0].close({ code: 1012 });
  await expect(page.getByText('Recovered after reconnect')).toBeVisible();
  await expect.poll(() => subscriptions.length).toBe(2);
  expect(historyFetches).toBe(2);
  expect(subscriptions[1]).toMatchObject({ op: 'sub', sessionId: SESSION_A, fromSeq: 2, fromOffset: 1280 });
});
