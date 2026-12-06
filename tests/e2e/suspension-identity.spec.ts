import { expect, SESSION_A, suspensionKey, test } from './fixture';

test.use({ reducedMotion: 'reduce', serviceWorkers: 'block' });

test('a decision applies only to the displayed approval when the native prompt changes', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  mockAside.allowConsoleError(/\b409\b/);
  const staleMessage = 'This request has changed. Review the latest prompt.';
  const suspension = (toolCallId: string, title: string) => ({ id: 'shared-native-id', title, kind: 'approval',
    toolCallId, request: { scope: { type: 'browser', action: 'read' } } });
  const old = suspension('old-tool', 'First sample approval');
  const current = suspension('current-tool', 'Current sample approval');
  const publish = (value: typeof old | undefined) => {
    mockAside.workspace = { ...mockAside.workspace, status: value ? 'suspended' : 'running', suspension: value,
      children: [{ id: 'SAMPLEAGENT00001', title: 'Secondary agent', status: 'idle' }] };
  };
  const attempted: unknown[] = [];
  const accepted: unknown[] = [];
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  publish(old);
  await page.route('**/api/native/sessions/' + SESSION_A + '/command', async route => {
    const body = route.request().postDataJSON();
    attempted.push(body);
    if (body.suspensionKey !== suspensionKey(current)) {
      await pending;
      publish(current);
      return route.fulfill({ status: 409, json: { detail: staleMessage } });
    }
    accepted.push(body);
    publish(undefined);
    await route.fulfill({ json: { result: { ok: true } } });
  });
  await page.goto('/c/' + SESSION_A);
  await page.getByRole('button', { name: old.title + ' Respond' }).click();
  const oldDialog = page.getByRole('dialog', { name: old.title });
  await oldDialog.getByRole('button', { name: 'Deny', exact: true }).click();
  const agents = page.getByRole('dialog', { name: 'Agents' });
  try {
    await expect.poll(() => attempted.length).toBe(1);
    await oldDialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: /^Open agents,/ }).click();
    await expect(agents).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByText(staleMessage, { exact: true })).toBeVisible();
  await expect(agents).toBeVisible();
  await agents.getByRole('button', { name: 'Close', exact: true }).click();
  expect(attempted).toEqual([{ command: 'resolve-suspension', suspensionKey: suspensionKey(old),
    response: { verdict: 'deny', always: false } }]);
  expect(accepted).toHaveLength(0);
  await expect(oldDialog).toBeHidden();
  await page.getByRole('button', { name: current.title + ' Respond' }).click();
  const currentDialog = page.getByRole('dialog', { name: current.title });
  await currentDialog.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(currentDialog).toBeHidden();
  expect(accepted).toEqual([{ command: 'resolve-suspension', suspensionKey: suspensionKey(current),
    response: { verdict: 'deny', always: false } }]);
});

test('an unkeyed native prompt remains visible for review and exposes no reply controls', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  mockAside.workspace = {
    ...mockAside.workspace, status: 'suspended',
    suspension: { title: 'Unkeyed sample approval', kind: 'approval',
      request: { scope: { type: 'browser', action: 'read' } } },
  };
  await page.goto('/c/' + SESSION_A);
  await page.getByRole('button', { name: 'Unkeyed sample approval Review' }).click();
  const dialog = page.getByRole('dialog', { name: 'Unkeyed sample approval' });
  await expect(dialog.getByText(/Review this request in Aside on your Mac/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^(Allow|Deny|Submit)$/ })).toHaveCount(0);
  expect(mockAside.calls.filter(call => call.path.endsWith('/command'))).toHaveLength(0);
});
