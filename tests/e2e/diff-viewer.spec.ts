import { test, expect, SESSION_A } from './fixture';

const PATCH = [
  'diff --git a/src/example.ts b/src/example.ts',
  '--- a/src/example.ts',
  '+++ b/src/example.ts',
  '@@ -12 +12 @@',
  '-const answer = 41;',
  '+const answer = 42;',
  'diff --git a/docs/example.md b/docs/example.md',
  '--- a/docs/example.md',
  '+++ b/docs/example.md',
  '@@ -4 +4 @@',
  '-Work in progress',
  '+Finished',
].join('\n');

test('opens a two-file response diff above the floating browser and restores focus', async ({ page, mockAside }, testInfo) => {
  mockAside.messages.get(SESSION_A)!.push({
    seq: 2,
    role: 'assistant',
    ts: Date.now(),
    responseId: 'diff-response',
    blocks: [{ type: 'text', text: '\x60\x60\x60diff\n' + PATCH + '\n\x60\x60\x60' }],
  });
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('region', { name: 'Browser preview' })).toBeVisible();
  const preview = page.getByRole('region', { name: 'Diff', exact: true });
  const open = preview.getByRole('button', { name: 'Open full screen' });
  await open.click();

  const modal = page.getByRole('dialog', { name: 'Diff', exact: true });
  await expect(modal).toBeVisible();
  await expect(modal).toContainText('Changes · 2 files');
  await expect(modal.getByText('const answer = 42;', { exact: true })).toBeVisible();
  await expect(modal.getByText('Finished', { exact: true })).toBeVisible();
  if (testInfo.project.name === 'desktop-chromium') {
    await modal.getByRole('button', { name: 'Unified view' }).click();
    await expect(modal.getByRole('button', { name: 'Split view' })).toBeVisible();
  } else {
    await expect(modal.getByRole('button', { name: /^(Unified|Split) view$/ })).toHaveCount(0);
  }

  await modal.getByRole('button', { name: 'Show raw text' }).click();
  await expect(modal.locator('pre')).toHaveText(PATCH);
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(open).toBeFocused();
});

test('renders a change preview inside activity details', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  const now = Date.now();
  mockAside.messages.get(SESSION_A)!.push(
    { seq: 2, role: 'assistant', ts: now, blocks: [{ type: 'toolCall', id: 'patch-call', name: 'shell', args: { title: 'Inspect patch' } }] },
    Object.assign({ seq: 3, role: 'toolResult' as const, ts: now + 1, blocks: [{ type: 'text', text: PATCH }] }, { toolCallId: 'patch-call' }),
  );
  await page.goto(`/c/${SESSION_A}`);
  await page.locator('summary').filter({ hasText: 'Inspect patch' }).click();
  const action = page.getByRole('region', { name: 'Inspect patch', exact: true });
  await action.getByText('Technical details', { exact: true }).click();
  const preview = action.getByRole('region', { name: 'Diff', exact: true });
  await expect(preview).toContainText('2 files');
  await preview.getByRole('button', { name: /^src\/\s*example\.ts/ }).click();
  await expect(preview.getByText('const answer = 42;', { exact: true })).toBeVisible();
});

test('opens a patch preview inside the Files sheet', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  await page.route(`**/api/native/files/sessions/${SESSION_A}/artifacts`, route => route.fulfill({
    json: { items: [{ name: 'changes.patch', path: 'output/changes.patch', absolutePath: '/tmp/changes.patch', bytes: PATCH.length, mtime: Date.now(), kind: 'text' }] },
  }));
  await page.route('**/artifact-preview?*', route => route.fulfill({ json: { content: PATCH } }));
  await page.goto(`/c/${SESSION_A}`);
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  await page.getByRole('complementary', { name: 'Conversations' }).getByRole('button', { name: 'Options for Alpha conversation' }).click();
  await page.getByRole('menuitem', { name: 'Files & outputs' }).click();
  const files = page.getByRole('dialog', { name: 'Files', exact: true });
  await files.getByRole('button', { name: /changes\.patch/ }).click();
  await expect(files.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'changes.patch');
  const open = files.getByRole('button', { name: 'Open full screen' });
  await open.click();

  const modal = page.getByRole('dialog', { name: 'Diff', exact: true });
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(files).toBeVisible();
  await expect(open).toBeFocused();
});
