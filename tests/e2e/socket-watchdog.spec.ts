import { test, expect, SESSION_A } from './fixture';

test.beforeEach(async ({ page }) => {
  await page.clock.install();
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('article', { name: 'Response' })).toContainText('Hello from the assistant.');
});

test('reconnects when the visible socket stays silent and does not answer a probe', async ({ page, mockAside }) => {
  await expect.poll(() => mockAside.socketConnections).toBe(1);
  mockAside.answerPings = false;
  await page.clock.runFor(45_000);
  expect(mockAside.socketConnections).toBe(1);
  await page.clock.runFor(25_000);
  await expect.poll(() => mockAside.socketConnections).toBe(2);
});

for (const responds of [true, false]) {
  test(`foreground probe ${responds ? 'keeps a healthy connection' : 'replaces a stalled connection'}`, async ({ page, mockAside }) => {
    await expect.poll(() => mockAside.socketConnections).toBe(1);
    mockAside.answerPings = responds;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(() => mockAside.socketMessages.filter(message => message.op === 'ping').length).toBe(1);
    await page.clock.runFor(7_000);
    await expect.poll(() => mockAside.socketConnections).toBe(responds ? 1 : 2);
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('Check the live connection');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByRole('article', { name: 'Response' }).last()).toContainText('Streamed assistant reply.');
  });
}
