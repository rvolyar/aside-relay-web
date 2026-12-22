import type { Locator, Page, WebSocketRoute } from '@playwright/test';
import { expect, NEW_SESSION, SESSION_A, SESSION_B, test } from '../fixture';

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce', actionTimeout: 5_000 });
test.describe.configure({ mode: 'parallel' });

const textShapes = {
  short: 'A straightforward message',
  multiline: 'First line of notes\n\nSecond line with details',
  mixedScript: 'Please send this to Київ and القاهرة',
  emoji: 'Compare the options 🏳️‍🌈 and 👩🏽‍💻',
};
const textCases = Object.entries(textShapes);
const chatScopes = ['existing', 'new'] as const;
const chats = [
  { id: SESSION_A, title: 'Alpha conversation', otherId: SESSION_B, otherTitle: 'Bravo conversation' },
  { id: SESSION_B, title: 'Bravo conversation', otherId: SESSION_A, otherTitle: 'Alpha conversation' },
] as const;
const draft = (page: Page) => page.locator('#draft');
const response = (page: Page) => page.getByRole('article', { name: 'Response', exact: true });
const send = (page: Page, name = 'Send message') => page.getByRole('button', { name, exact: true });
const newChat = (page: Page) => page.locator('#header').getByRole('button', { name: 'New chat', exact: true });

function row(seq: number, role: 'user' | 'assistant', text: string, responseId?: string) {
  return { seq, role, blocks: [{ type: 'text', text }], ts: 1780000000000 + seq, ...(responseId ? { responseId } : {}) };
}

function gate() {
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function showSidebar(page: Page) {
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  return page.getByRole('complementary', { name: 'Conversations' });
}

async function selectChat(page: Page, title: string) {
  const sidebar = await showSidebar(page);
  await sidebar.getByRole('button', { name: new RegExp('^' + title) }).click();
}

async function openChat(page: Page, scope: 'existing' | 'new' = 'existing') {
  await page.goto(`/c/${SESSION_A}`);
  await expect(response(page)).toContainText('Hello from the assistant.');
  if (scope === 'new') {
    await newChat(page).click();
    await expect(page).toHaveURL('/');
  }
  await expect(draft(page)).toBeEnabled();
}

async function activate(control: Locator, isMobile: boolean) {
  if (isMobile) await control.tap();
  else await control.click();
}

async function disableIdleWarmup(page: Page) {
  // WebKit can cancel an intercepted warmup as Playwright replaces the document.
  // Cache and page lifecycle tests exercise preloading separately.
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } }));
}

async function messageMenu(row: Locator, page: Page) {
  await row.press('Shift+F10');
  const menu = page.getByRole('menu', { name: 'Message options' });
  await expect(menu).toBeVisible();
  return menu;
}

test.beforeEach(async ({ mockAside }) => { mockAside.tabs = []; });

test.describe('draft lifecycle', () => {
  const draftActions = ['reload', 'settings', 'switch', 'clear-and-reload', 'same-origin-reload'] as const;
  for (const scope of chatScopes) for (const action of draftActions) for (const [shape, content] of textCases) {
    test(`MSG-DRAFT/${scope}/${action}/${shape}`, async ({ page, mockAside }) => {
      if (action === 'reload' || action === 'clear-and-reload' || action === 'same-origin-reload') await disableIdleWarmup(page);
      await openChat(page, scope);
      await expect(draft(page)).not.toBeFocused();
      await draft(page).fill(content);
      await draft(page).blur();
      const original = scope === 'new' ? '/' : `/c/${SESSION_A}`;
      const key = scope === 'new' ? ':new' : SESSION_A;
      const persisted = () => page.evaluate(id => JSON.parse(sessionStorage.getItem('asideRelayDrafts') ?? '{}')[id] ?? '', key);
      await expect.poll(persisted).toBe(content);

      if (action === 'reload') await page.reload();
      else if (action === 'settings') {
        const sidebar = await showSidebar(page);
        await sidebar.getByRole('button', { name: /^Settings/ }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await expect(settings).toBeVisible();
        await settings.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(settings).toBeHidden();
      } else if (action === 'switch') {
        await selectChat(page, 'Bravo conversation');
        await expect(page).toHaveURL(`/c/${SESSION_B}`);
        await expect(draft(page)).toHaveValue('');
        await draft(page).fill('Separate Bravo draft');
        await draft(page).blur();
        if (scope === 'new') await newChat(page).click();
        else await selectChat(page, 'Alpha conversation');
      } else if (action === 'clear-and-reload') {
        await draft(page).clear();
        await expect.poll(persisted).toBe('');
        await page.reload();
      } else {
        await page.goto(`/c/${SESSION_B}`);
        await expect(draft(page)).toHaveValue('');
        await page.goto(original === '/' ? `/c/${SESSION_A}` : original);
        if (scope === 'new') await newChat(page).click();
      }
      await expect(page).toHaveURL(original);
      await expect(draft(page)).toHaveValue(action === 'clear-and-reload' ? '' : content);
      expect(mockAside.socketMessages.filter(frame => frame.op === 'run' || frame.op === 'continue')).toHaveLength(0);
    });
  }
});

test.describe('message delivery', () => {
  const deliveryActions = ['delayed-acceptance', 'duplicate-activation', 'failure-and-retry', 'failure-after-switch', 'reload-after-acceptance'] as const;
  for (const scope of chatScopes) for (const action of deliveryActions) for (const [shape, content] of textCases) {
    test(`MSG-SEND/${scope}/${action}/${shape}`, async ({ page, mockAside, isMobile }) => {
      if (action === 'reload-after-acceptance') await disableIdleWarmup(page);
      const destination = scope === 'new' ? NEW_SESSION : SESSION_A;
      const useRest = action === 'failure-after-switch' && (shape === 'emoji' || shape === 'mixedScript');
      const httpDeliveries: { body: unknown; release: () => void }[] = [];
      if (useRest) {
        await page.addInitScript(() => {
          // Keep WebSockets offline to exercise HTTP delivery without disconnecting fetch.
          Object.defineProperty(window, 'WebSocket', { value: class OfflineSocket {
            static OPEN = 1;
            readyState = 3;
            close() {}
          } });
        });
        const path = scope === 'new' ? '/api/runs' : `/api/sessions/${SESSION_A}/messages`;
        await page.route(url => url.pathname === path, async route => {
          if (route.request().method() !== 'POST') return route.fallback();
          const request = gate();
          const shouldFail = httpDeliveries.length === 0;
          const body = route.request().postDataJSON() as { prompt: string };
          httpDeliveries.push({ body, release: request.release });
          await request.wait;
          if (shouldFail) {
            mockAside.failNextSend = false;
            return route.fulfill({ status: 503, json: { detail: 'Synthetic delivery failure' } });
          }
          const rows = mockAside.messages.get(destination) ?? [];
          mockAside.messages.set(destination, [...rows, row(rows.length, 'user', body.prompt), row(rows.length + 1, 'assistant', 'Streamed assistant reply.')]);
          if (scope === 'new') mockAside.sessions.unshift({
            ...mockAside.sessions[0], id: destination, title: body.prompt, isPinned: false, pinned: false,
          });
          return route.fulfill({ status: 202, json: { sessionId: destination, runId: 'test-http-run', running: true } });
        });
      }
      await openChat(page, scope);
      if (!useRest) await expect.poll(() => mockAside.socketConnections).toBeGreaterThan(0);
      const deliveries = () => mockAside.socketMessages.filter(frame => frame.op === (scope === 'new' ? 'run' : 'continue'));
      const deliveryCount = () => useRest ? httpDeliveries.length : deliveries().length;
      const release = () => useRest ? httpDeliveries.at(-1)?.release() : mockAside.releaseRun();
      mockAside.pauseRuns = action === 'delayed-acceptance' || action === 'duplicate-activation' || action === 'failure-after-switch';
      mockAside.failNextSend = action === 'failure-and-retry' || action === 'failure-after-switch';
      await draft(page).fill(content);
      await expect(send(page)).toBeEnabled();

      if (action === 'duplicate-activation') {
        // Two activation events can reach the same mounted control before React repaints.
        await send(page).evaluate(button => {
          (button as HTMLButtonElement).click();
          (button as HTMLButtonElement).click();
        });
      } else await activate(send(page), isMobile);
      if (mockAside.pauseRuns) {
        try {
          await expect.poll(deliveryCount).toBe(1);
          await expect(draft(page)).toHaveValue('');
          await expect(draft(page)).not.toBeFocused();
          await expect(page.getByRole('article', { name: 'Sending message' })).toContainText(content.split('\n')[0]);
          if (action === 'failure-after-switch') {
            await selectChat(page, 'Bravo conversation');
            await expect(response(page)).toHaveText('I am waiting for approval.');
            await draft(page).fill('A draft in the other conversation');
            await draft(page).blur();
          }
        } finally {
          release();
        }
      }
      if (action === 'failure-after-switch') {
        await expect.poll(() => mockAside.failNextSend).toBe(false);
        await expect(page).toHaveURL(`/c/${SESSION_B}`);
        await expect(draft(page)).toHaveValue('A draft in the other conversation');
        if (scope === 'new') await newChat(page).click();
        else await selectChat(page, 'Alpha conversation');
        await expect(draft(page)).toHaveValue(content);
        expect(deliveryCount()).toBe(1);

        await activate(send(page), isMobile);
        try {
          await expect.poll(deliveryCount).toBe(2);
          await selectChat(page, 'Bravo conversation');
          await expect(response(page)).toHaveText('I am waiting for approval.');
        } finally {
          release();
        }
        await expect.poll(() => mockAside.messages.get(destination)?.some(message => message.role === 'user'
          && message.blocks.some(block => (block as { text?: string }).text === content))).toBe(true);
        await expect(page).toHaveURL(`/c/${SESSION_B}`);
        await expect(draft(page)).toHaveValue('A draft in the other conversation');
        if (scope === 'new') await newChat(page).click();
        else await selectChat(page, 'Alpha conversation');
        await expect(draft(page)).toHaveValue('');
        expect(deliveryCount()).toBe(2);
        return;
      }
      if (action === 'failure-and-retry') {
        await expect(page.getByRole('alert')).toBeVisible();
        await expect(draft(page)).toHaveValue(content);
        await expect(page).toHaveURL(scope === 'new' ? '/' : `/c/${SESSION_A}`);
        await activate(send(page), isMobile);
      }
      await expect(page).toHaveURL(`/c/${destination}`);
      await expect(response(page).last()).toHaveText('Streamed assistant reply.');
      const matching = page.getByRole('article', { name: 'Your message' }).filter({ hasText: content.split('\n')[0] });
      await expect(matching).toHaveCount(1);
      expect(await matching.textContent()).toBe(content);
      await expect(draft(page)).toHaveValue('');
      expect(deliveries()).toHaveLength(action === 'failure-and-retry' ? 2 : 1);
      expect(deliveries().at(-1)).toMatchObject({ prompt: content });
      if (scope === 'existing') expect(deliveries().at(-1)?.sessionId).toBe(SESSION_A);
      if (action === 'reload-after-acceptance') {
        await page.reload();
        await expect(response(page).last()).toHaveText('Streamed assistant reply.');
        await expect(draft(page)).toHaveValue('');
        await expect(matching).toHaveCount(1);
      }
    });
  }
});

test.describe('follow-up queue', () => {
  const preferences = ['queue', 'steer'] as const;
  const starting = ['empty', 'has-waiting', 'has-error', 'paused'] as const;
  const actions = ['enqueue', 'edit', 'cancel', 'steer', 'failed-cancel-retry'] as const;
  const queuePath = `/api/sessions/${SESSION_A}/followups`;
  const text = 'A separate follow-up note';
  const earlier = 'Earlier follow-up remains queued';
  for (const preference of preferences) for (const initial of starting) for (const action of actions) {
    test(`MSG-QUEUE/${preference}/${initial}/${action}`, async ({ page, mockAside, isMobile }) => {
      mockAside.running.add(SESSION_A);
      mockAside.sessions[0].status = 'running';
      mockAside.preferences.followUpBehavior = preference;
      mockAside.queuePaused = initial === 'paused';
      if (initial !== 'empty') mockAside.followups.set(SESSION_A, [{
        id: 'earlier-follow-up', prompt: earlier, attachments: [], status: initial === 'has-error' ? 'error' : 'queued',
      }]);
      await openChat(page);
      await expect(page.getByRole('status', { name: 'Working' })).toBeVisible();
      if (initial === 'paused') await expect(page.getByText('Queue paused', { exact: false })).toBeVisible();

      const queued = page.getByRole('article', { name: 'Queued message ' + (initial === 'empty' ? '1' : '2'), exact: true });
      const release = mockAside.holdNextRequest('POST', queuePath);
      const submit = send(page, preference === 'queue' ? 'Queue message' : 'Steer message');
      try {
        await draft(page).fill(text);
        await activate(submit, isMobile);
        await expect(queued).toContainText(text);
        await expect(draft(page)).toHaveValue('');
      } finally {
        release();
      }
      await expect.poll(() => mockAside.followups.get(SESSION_A)?.filter(item => item.prompt === text).length).toBe(1);
      const item = mockAside.followups.get(SESSION_A)!.find(entry => entry.prompt === text)!;
      const itemPath = `${queuePath}/${item.id}`;
      const openOptions = async () => {
        await queued.getByRole('button', { name: /^Options for queued message/ }).click();
        return page.getByRole('menu', { name: /^Options for queued message/ });
      };
      const posts = mockAside.calls.filter(call => call.method === 'POST' && call.path === queuePath);
      expect(posts).toHaveLength(1);
      expect(posts[0].body).toMatchObject({ prompt: text, delivery: preference });
      if (action === 'edit') {
        await (await openOptions()).getByRole('menuitem', { name: 'Edit message' }).click();
        const editor = queued.getByRole('textbox', { name: /^Edit queued message/ });
        await expect(editor).toHaveValue(text);
        await editor.fill('Edited follow-up with a second detail');
        await queued.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(page.getByRole('article', { name: /^Queued message/ }).filter({ hasText: 'Edited follow-up with a second detail' })).toBeVisible();
        await expect.poll(() => item.prompt).toBe('Edited follow-up with a second detail');
      } else if (action === 'cancel' || action === 'failed-cancel-retry') {
        if (action === 'failed-cancel-retry') {
          const fail = mockAside.holdNextRequest('DELETE', itemPath, 503);
          try {
            await (await openOptions()).getByRole('menuitem', { name: 'Cancel message' }).click();
            await expect(queued).toHaveCount(0);
          } finally {
            fail();
          }
          await expect(page.getByText('Couldn\'t update the message.', { exact: false })).toBeVisible();
          await expect(queued).toBeVisible();
          expect(mockAside.followups.get(SESSION_A)?.some(entry => entry.id === item.id)).toBe(true);
        }
        await (await openOptions()).getByRole('menuitem', { name: 'Cancel message' }).click();
        await expect(queued).toHaveCount(0);
        await expect.poll(() => mockAside.followups.get(SESSION_A)?.some(entry => entry.id === item.id)).toBe(false);
      } else if (action === 'steer') {
        const hold = mockAside.holdNextRequest('POST', `${itemPath}/steer`);
        try {
          await activate(queued.getByRole('button', { name: 'Steer now', exact: true }), isMobile);
          await expect(queued).toContainText('Sending…');
        } finally {
          hold();
        }
        await expect(queued).toHaveCount(0);
        expect(mockAside.calls.filter(call => call.method === 'POST' && call.path === `${itemPath}/steer`)).toHaveLength(1);
      }
      if (initial !== 'empty') {
        await expect(page.getByRole('article', { name: /^Queued message/ }).filter({ hasText: earlier })).toBeVisible();
        expect(mockAside.followups.get(SESSION_A)?.filter(entry => entry.id === 'earlier-follow-up')).toHaveLength(1);
      }
    });
  }
});

test.describe('live reply reconciliation', () => {
  const streams = ['increment', 'duplicate', 'skip-revision', 'other-chat-frames', 'switch-and-replay'] as const;
  for (const chat of chats) for (const action of streams) for (const [shape, content] of textCases) {
    test(`MSG-STREAM/${chat.id}/${action}/${shape}`, async ({ page, mockAside }) => {
      const subscriptions: string[] = [];
      const snapshots = new Map<string, ReturnType<typeof delta>>();
      const responseId = (id: string) => 'audit-reply-' + id;
      const pending = 'The assistant is composing ' + shape;
      const progressed = 'The assistant has more detail ' + shape;
      const other = 'A different active conversation';
      const stale = 'An obsolete version must not replace the current reply';
      let socket: WebSocketRoute | undefined;
      function delta(id: string, revision: number, text: string) {
        return { op: 'msg.delta', sessionId: id, runId: 'run-' + id, streamId: 'stream-' + id, responseId: responseId(id), revision, text, done: false };
      }
      for (const id of [chat.id, chat.otherId]) {
        mockAside.running.add(id);
        mockAside.messages.set(id, [row(0, 'user', 'Prompt for ' + id)]);
        snapshots.set(id, delta(id, 1, id === chat.id ? pending : other));
      }
      await page.routeWebSocket('**/ws', route => {
        socket = route;
        route.send(JSON.stringify({ op: 'hello', running: [chat.id, chat.otherId] }));
        route.onMessage(raw => {
          const command = JSON.parse(String(raw));
          if (command.op === 'ping') route.send(JSON.stringify({ op: 'pong' }));
          if (command.op !== 'sub') return;
          subscriptions.push(command.sessionId);
          const snapshot = snapshots.get(command.sessionId);
          if (snapshot) route.send(JSON.stringify(snapshot));
        });
      });
      function emit(value: object) { socket!.send(JSON.stringify(value)); }
      await page.goto(`/c/${chat.id}`);
      await expect(response(page)).toHaveAttribute('aria-busy', 'true');
      await expect(response(page)).toHaveText(pending);
      if (action === 'switch-and-replay') {
        await selectChat(page, chat.otherTitle);
        await expect(response(page)).toHaveText(other);
        await expect(page.getByText(pending, { exact: true })).toHaveCount(0);
        snapshots.set(chat.id, delta(chat.id, 2, progressed));
        await selectChat(page, chat.title);
        await expect(response(page)).toHaveText(progressed);
        expect(subscriptions).toEqual([chat.id, chat.otherId, chat.id]);
      } else {
        const revision = action === 'skip-revision' ? 15 : 2;
        emit(delta(chat.id, revision, progressed));
        await expect(response(page)).toHaveText(progressed);
        if (action === 'duplicate') {
          emit(delta(chat.id, revision, stale));
          emit(delta(chat.id, 1, stale));
        }
        if (action === 'other-chat-frames') {
          emit(delta(chat.otherId, 80, other));
          emit({ op: 'msg', sessionId: chat.otherId, message: row(1, 'assistant', other, responseId(chat.otherId)) });
        }
      }
      const committed = row(1, 'assistant', content, responseId(chat.id));
      emit({ op: 'msg', sessionId: chat.id, message: committed });
      emit(delta(chat.id, 400, stale));
      emit({ op: 'run.done', sessionId: chat.id, runId: 'run-' + chat.id });
      await expect(response(page)).toHaveCount(1);
      await expect(response(page)).toContainText(content.split('\n')[0]);
      await expect(response(page)).not.toHaveAttribute('aria-busy', 'true');
      await expect(page.getByText(stale, { exact: true })).toHaveCount(0);
      await expect(page.getByText(other, { exact: true })).toHaveCount(0);
    });
  }
});

test.describe('transcript message actions', () => {
  const roles = ['user', 'assistant'] as const;
  const actions = ['copy', 'copy-denied', 'role-action', 'jump', 'select-text'] as const;
  for (const role of roles) for (const action of actions) for (const [shape, content] of textCases) {
    test(`MSG-ACTION/${role}/${action}/${shape}`, async ({ page, mockAside }) => {
      const question = role === 'user' ? content : 'Synthetic prompt for transcript actions';
      mockAside.messages.set(SESSION_A, [row(0, 'user', question), row(1, 'assistant', role === 'assistant' ? content : 'Synthetic answer')]);
      await page.addInitScript(reject => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: async (value: string) => {
            if (reject) throw new Error('Clipboard permission denied');
            document.documentElement.dataset.auditClipboard = value;
          } },
        });
      }, action === 'copy-denied');
      await page.goto(`/c/${SESSION_A}`);
      const article = page.getByRole('article', { name: role === 'user' ? 'Your message' : 'Response', exact: true });
      await expect(article).toContainText(content.split('\n')[0]);
      const menu = await messageMenu(article, page);
      if (action === 'copy' || action === 'copy-denied') {
        await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
        const notice = action === 'copy' ? 'Copied to clipboard' : 'Could not copy. Select the text to copy it.';
        await expect(page.getByText(notice, { exact: true })).toBeVisible();
        if (action === 'copy') await expect(page.locator('html')).toHaveAttribute('data-audit-clipboard', content);
        else await expect(page.locator('html')).not.toHaveAttribute('data-audit-clipboard', /.+/);
        await expect(article).toBeFocused();
      } else if (action === 'role-action') {
        if (role === 'user') {
          await menu.getByRole('menuitem', { name: 'Edit message' }).click();
          const editor = page.getByRole('dialog', { name: 'Edit message' });
          await expect(editor.getByRole('textbox')).toHaveValue(content);
          const edited = content + '\nA clarified final line';
          await editor.getByRole('textbox').fill(edited);
          await editor.getByRole('button', { name: 'Save', exact: true }).click();
          await expect(page.getByText('Message updated.', { exact: true })).toBeVisible();
          expect(mockAside.calls.find(call => call.method === 'POST' && call.path === `/api/native/sessions/${SESSION_A}/command`)?.body)
            .toEqual({ command: 'edit-user-message', seq: 0, content: edited });
        } else {
          await menu.getByRole('menuitem', { name: 'Add to chat' }).click();
          await expect(draft(page)).toHaveValue(content.split('\n').map(line => '> ' + line).join('\n') + '\n\n');
          await expect(draft(page)).toBeFocused();
        }
      } else if (action === 'jump') {
        await menu.getByRole('menuitem', { name: /^Jump to turn/ }).click();
        const turns = page.getByRole('dialog', { name: 'Jump to turn' });
        await turns.getByRole('button', { name: question.replace(/\s+/g, ' '), exact: true }).click();
        await expect(turns).toBeHidden();
        await expect(page.getByRole('article', { name: 'Your message' })).toBeInViewport();
      } else {
        await menu.getByRole('menuitem', { name: 'Select text' }).click();
        await expect(article).toBeFocused();
        await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toContain(content.split('\n')[0]);
      }
      await expect(menu).toBeHidden();
      await expect(page).toHaveURL(`/c/${SESSION_A}`);
    });
  }
});

test.describe('older history', () => {
  const historyActions = ['prepend', 'retry', 'overlap', 'empty-page', 'jump-after-prepend'] as const;
  for (const chat of chats) for (const size of [2, 6, 16, 36]) for (const action of historyActions) {
    test(`MSG-HISTORY/${chat.id}/${size}/${action}`, async ({ page, mockAside }) => {
      const latestUser = 'Recent question';
      const latestAssistant = 'Recent answer';
      const earlier = Array.from({ length: size }, (_, seq) =>
        row(seq, seq % 2 ? 'assistant' : 'user', `Recovered turn ${seq}`));
      const recent = [row(size, 'user', latestUser), row(size + 1, 'assistant', latestAssistant)];
      const requests: number[] = [];
      if (action === 'retry') mockAside.allowConsoleError(/503/);
      await page.route(`**/api/sessions/${chat.id}/messages?*`, route => {
        const before = new URL(route.request().url()).searchParams.get('before');
        let messages = recent;
        let hasOlder = true;
        if (before !== null) {
          requests.push(Number(before));
          if (action === 'retry' && requests.length === 1) return route.fulfill({ status: 503, json: { error: 'Try again' } });
          messages = action === 'empty-page' ? [] : action === 'overlap' ? [...earlier, recent[0]] : earlier;
          hasOlder = action === 'empty-page';
        }
        return route.fulfill({ json: { sessionId: chat.id, messages, hasOlder, offset: 300, nextSeq: size + 2, running: false } });
      });
      await page.goto(`/c/${chat.id}`);
      await expect(response(page)).toHaveText(latestAssistant);
      const menu = await messageMenu(response(page), page);
      await menu.getByRole('menuitem', { name: /^Jump to turn/ }).click();
      const turns = page.getByRole('dialog', { name: 'Jump to turn' });
      await turns.getByRole('button', { name: 'Load older messages', exact: true }).click();
      if (action === 'retry') {
        const retry = turns.getByRole('button', { name: 'Retry loading older messages', exact: true });
        await expect(retry).toBeVisible();
        await retry.click();
      }
      await expect(turns.getByRole('button', { name: /Load older messages|Loading older messages/ })).toHaveCount(0);
      await expect(turns.getByRole('button', { name: latestUser, exact: true })).toHaveCount(1);
      expect(requests).toEqual(action === 'retry' ? [size, size] : [size]);
      if (action === 'empty-page') {
        await expect(turns.getByRole('button', { name: /^Recovered turn/ })).toHaveCount(0);
      } else {
        await expect(turns.getByRole('button', { name: /^Recovered turn/ })).toHaveCount(size / 2);
        if (action === 'jump-after-prepend') {
          await turns.getByRole('button', { name: 'Recovered turn 0', exact: true }).click();
          await expect(turns).toBeHidden();
          await expect(page.getByRole('article', { name: 'Your message' }).filter({ hasText: /^Recovered turn 0$/ })).toBeInViewport();
        }
      }
    });
  }
});

test.describe('keyboard and input guards', () => {
  const guards = ['empty', 'whitespace', 'shift-enter', 'enter', 'composition'] as const;
  for (const scope of chatScopes) for (const action of guards) {
    test(`MSG-INPUT/${scope}/${action}`, async ({ page, mockAside }) => {
      await openChat(page, scope);
      await expect.poll(() => mockAside.socketConnections).toBeGreaterThan(0);
      const submitCount = () => mockAside.socketMessages.filter(frame => frame.op === 'run' || frame.op === 'continue').length;
      if (action === 'empty' || action === 'whitespace') {
        await draft(page).fill(action === 'whitespace' ? ' \n \t ' : '');
        await expect(send(page)).toBeDisabled();
        await draft(page).press('Enter');
      } else {
        const text = action === 'composition' ? '日本語' : 'A line I am writing';
        await draft(page).fill(text);
        if (action === 'composition') {
          const allowedDefault = await draft(page).evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', bubbles: true, cancelable: true, isComposing: true,
          })));
          expect(allowedDefault).toBe(true);
          await expect(draft(page)).toHaveValue(text);
        } else {
          await draft(page).press(action === 'shift-enter' ? 'Shift+Enter' : 'Enter');
          const desktopEnterSends = action === 'enter' && await page.evaluate(() => matchMedia('(pointer: fine)').matches);
          if (desktopEnterSends) {
            await expect(response(page).last()).toHaveText('Streamed assistant reply.');
            expect(submitCount()).toBe(1);
            return;
          }
          await expect(draft(page)).toHaveValue(text + '\n');
        }
      }
      expect(submitCount()).toBe(0);
    });
  }
});
