import { test, expect, SESSION_A } from './fixture';

test.beforeEach(async ({ page, mockAside }) => {
  mockAside.running.add(SESSION_A);
  mockAside.sessions[0].status = 'running';
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('status', { name: 'Working' })).toBeVisible();
});

test('typed follow-up can be edited and steered in one tap', async ({ page, mockAside, isMobile }) => {
  const releaseEnqueue = mockAside.holdNextRequest('POST', `/api/sessions/${SESSION_A}/followups`);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Queued follow-up');
  const queue = page.getByRole('button', { name: 'Queue message' });
  if (isMobile) await queue.tap();
  else await queue.click();
  const queued = page.getByRole('article', { name: 'Queued message 1' });
  try { await expect(queued).toContainText('Queued follow-up'); }
  finally { releaseEnqueue(); }
  const minimizeBrowser = page.getByRole('button', { name: 'Minimize browser preview' });
  if (await minimizeBrowser.isVisible()) await minimizeBrowser.click();

  await queued.getByRole('button', { name: 'Options for queued message 1' }).click();
  await page.getByRole('menuitem', { name: 'Edit message' }).click();
  const editor = page.getByRole('textbox', { name: 'Edit queued message 1' });
  await editor.fill('Edited follow-up');
  await queued.getByRole('button', { name: 'Save' }).click();
  await expect(queued).toContainText('Edited follow-up');

  const releaseSteer = mockAside.holdNextRequest('POST', /\/api\/sessions\/[^/]+\/followups\/[^/]+\/steer$/);
  const steer = queued.getByRole('button', { name: 'Steer now', exact: true });
  try {
    if (isMobile) await steer.tap();
    else await steer.click();
    await expect(queued).toContainText('Sending…');
    await expect(steer).toBeDisabled();
  } finally { releaseSteer(); }
  await expect(queued).toHaveCount(0);
  expect(mockAside.calls.filter(call => call.method === 'POST' && /\/followups\/[^/]+\/steer$/.test(call.path))).toHaveLength(1);
});

test('steer preference changes submission delivery and queued messages can be canceled', async ({ page, mockAside }, testInfo) => {
  mockAside.preferences.followUpBehavior = 'steer';
  await page.reload();
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Steer by default');
  const steer = page.getByRole('button', { name: 'Steer message' });
  if (testInfo.project.name === 'mobile-webkit') await steer.tap();
  else await steer.click();
  await expect.poll(() => mockAside.calls.some(call => call.method === 'POST' && call.path === `/api/sessions/${SESSION_A}/followups` && Reflect.get(call.body as object, 'delivery') === 'steer')).toBe(true);

  const queued = page.getByRole('article', { name: 'Queued message 1' });
  const minimizeBrowser = page.getByRole('button', { name: 'Minimize browser preview' });
  if (await minimizeBrowser.isVisible()) await minimizeBrowser.click();
  const releaseCancel = mockAside.holdNextRequest('DELETE', /\/api\/sessions\/[^/]+\/followups\/[^/]+$/);
  await queued.getByRole('button', { name: 'Options for queued message 1' }).click();
  await page.getByRole('menuitem', { name: 'Cancel message' }).click();
  try { await expect(queued).toHaveCount(0); }
  finally { releaseCancel(); }
});

test('paused queue resumes before the request completes', async ({ page, mockAside }) => {
  mockAside.queuePaused = true;
  await page.reload();
  const paused = page.getByRole('status').filter({ hasText: 'Queue paused' });
  await expect(paused).toBeVisible();
  const minimizeBrowser = page.getByRole('button', { name: 'Minimize browser preview' });
  if (await minimizeBrowser.isVisible()) await minimizeBrowser.click();
  const releaseResume = mockAside.holdNextRequest('POST', `/api/sessions/${SESSION_A}/followups/resume`);
  await paused.getByRole('button', { name: 'Resume' }).click();
  try { await expect(paused).toHaveCount(0); }
  finally { releaseResume(); }
});
