import { test, expect, SESSION_A } from './fixture';

const CHILD = 'agentdismiss001';
const path = `/api/sessions/${CHILD}/messages`;

const DISMISSALS = [
  { source: 'Agents', action: 'Close' },
  { source: 'Activity', action: 'Close' },
  { source: 'Activity', action: 'View outputs (1)' },
] as const;

for (const { source, action } of DISMISSALS) {
  test(`closing ${source} via ${action} cancels a pending agent transcript request`, async ({ page }, testInfo) => {
    test.skip(source === 'Activity' && testInfo.project.name !== 'mobile-webkit', 'The compact Activity control is shown by the iPhone keyboard.');
    if (source === 'Activity') {
      await page.addInitScript(() => {
        const viewport = new EventTarget();
        Object.defineProperties(viewport, {
          height: { configurable: true, get: () => window.innerHeight },
          width: { get: () => window.innerWidth },
          offsetTop: { value: 0 },
          offsetLeft: { value: 0 },
          scale: { value: 1 },
        });
        Object.defineProperty(window, 'visualViewport', { value: viewport });
      });
    }

    // Delay a real transcript response, then race it against dismissal of its UI.
    let respond: () => void = () => undefined;
    const pending = new Promise<void>(resolve => { respond = resolve; });
    await page.route(`**${path}?*`, async route => {
      await pending;
      await route.fulfill({ json: {
        sessionId: CHILD, messages: [{ seq: 0, ts: 1_800_000_000_000, role: 'assistant',
          blocks: [{ type: 'text', text: 'The delayed transcript is ready.' }] }],
        running: false, nextSeq: 1, offset: 0,
      } }).catch(() => undefined);
    });
    await page.route(`**/api/native/sessions/${SESSION_A}?brief=true`, route => route.fulfill({ json: {
      session: { id: SESSION_A, status: 'idle' },
      children: [{ id: CHILD, title: 'Slow transcript', status: 'idle' }],
      outputs: [{ id: 'result', name: 'result.txt' }],
    } }));

    await page.goto(`/c/${SESSION_A}`);
    const draft = page.locator('#draft');
    const agentShortcut = page.getByRole('button', { name: /^Open agents,/ });
    await expect(agentShortcut).toBeVisible();
    await draft.fill('Keep the original draft');
    if (source === 'Activity') {
      await page.evaluate(() => {
        const viewport = window.visualViewport!;
        Object.defineProperty(viewport, 'height', { value: window.innerHeight - 280, configurable: true });
        viewport.dispatchEvent(new Event('resize'));
      });
      await page.getByRole('button', { name: /^Activity, 1 agent,/ }).tap();
    } else {
      await draft.blur();
      await agentShortcut.click();
    }

    const dialog = page.getByRole('dialog', { name: source, exact: true });
    const request = page.waitForRequest(candidate => new URL(candidate.url()).pathname === path);
    await dialog.getByRole('button', { name: 'Open', exact: true }).click();
    await request;
    await expect(dialog.getByRole('button', { name: 'Opening…' })).toBeDisabled();
    const canceled = page.waitForEvent('requestfailed', { predicate: candidate => new URL(candidate.url()).pathname === path, timeout: 5_000 });
    try {
      await dialog.getByRole('button', { name: action, exact: true }).click();
      await canceled;
      await expect(dialog).toHaveCount(0);
      if (action === 'View outputs (1)') {
        await expect(page).toHaveURL(new RegExp(`/files\\?session=${SESSION_A}$`));
        const files = page.getByRole('dialog', { name: 'Files', exact: true });
        await expect(files).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(files).toHaveCount(0);
      }
      await expect(page).toHaveURL(new RegExp(`/c/${SESSION_A}$`));
      await expect(draft).toHaveValue('Keep the original draft');
    } finally { respond(); }
  });
}
