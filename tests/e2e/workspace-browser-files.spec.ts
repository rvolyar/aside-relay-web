import { BROWSER_TAB_TITLE, test, expect, SESSION_A } from './fixture';

test('subagent approval omits always-allow and resolves optimistically', async ({ page, mockAside }) => {
  mockAside.workspace = {
    status: 'suspended', summary: 'Waiting for permission.', agents: [], todos: [], outputs: [],
    suspension: { kind: 'permission-approval', toolCallId: 'tool-approval-1', title: 'Approval needed', request: { message: 'Allow browser access?', source: { taskId: 'subagent-task-1' } } },
  };
  await page.goto(`/c/${SESSION_A}`);
  await page.getByRole('button', { name: /Approval needed/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Approval needed' });
  await expect(dialog.getByText('Do not ask again')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Allow' }).click();
  await expect(dialog).toBeHidden();
  expect(mockAside.calls.some(call => call.path.endsWith('/command') && Reflect.get(call.body as object, 'command') === 'resolve-suspension' && Reflect.get(Reflect.get(call.body as object, 'response') as object, 'always') === false)).toBe(true);
});

for (const scope of ['computer', 'network'] as const) {
test(`native ${scope} access stays pending until it is answered in Aside`, async ({ page, mockAside }) => {
  mockAside.workspace = {
    status: 'suspended', summary: 'Waiting for permission.', agents: [], todos: [], outputs: [],
    suspension: {
      id: 'computer-approval-1', kind: 'approval', toolCallId: 'tool-computer-1',
      ...(scope === 'network' ? { requestId: 'native-request-1' } : {}),
      request: { scope: { type: scope, actions: ['read'] } },
    },
  };
  await page.goto(`/c/${SESSION_A}`);
  const approval = page.getByRole('button', { name: 'Approval needed Review' });
  await approval.click();
  const dialog = page.getByRole('dialog', { name: 'Approval needed' });
  if (scope === 'computer') await expect(dialog.getByText('Access this computer')).toBeVisible();
  await expect(dialog.getByText(/Review this request in Aside on your Mac/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^(Allow|Deny)$/ })).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  expect(mockAside.calls.filter(call => call.path.endsWith('/command'))).toHaveLength(0);

  mockAside.workspace = { ...mockAside.workspace, status: 'running', suspension: undefined };
  await expect(dialog).toBeHidden();
  await expect(approval).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Details', exact: true })).toBeVisible();
  expect(mockAside.calls.filter(call => call.path.endsWith('/command'))).toHaveLength(0);
});
}

test('an ordinary browser approval can still be denied once', async ({ page, mockAside }) => {
  mockAside.workspace = {
    status: 'suspended', summary: 'Waiting for permission.', agents: [], todos: [], outputs: [],
    suspension: { kind: 'approval', toolCallId: 'tool-browser-1', request: { scope: { type: 'browser', action: 'read' } } },
  };
  await page.goto(`/c/${SESSION_A}`);
  await page.getByRole('button', { name: 'Approval needed Respond' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approval needed' });
  await dialog.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(mockAside.calls.filter(call => call.path.endsWith('/command')).map(call => call.body)).toEqual([
    { command: 'resolve-suspension', response: { verdict: 'deny', always: false } },
  ]);
});

test('browser preview supports keyboard movement, minimize, restore, expand, and close', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The phone uses a docked browser entry.');
  await page.goto(`/c/${SESSION_A}`);
  const preview = page.getByRole('region', { name: 'Browser preview' });
  await expect(preview).toBeVisible();
  async function stablePreviewBox() {
    let previous: Awaited<ReturnType<typeof preview.boundingBox>>;
    let current: Awaited<ReturnType<typeof preview.boundingBox>>;
    await expect.poll(async () => {
      current = await preview.boundingBox();
      const isStable = !!current && !!previous && Math.abs(current.x - previous.x) < .5 && Math.abs(current.y - previous.y) < .5 && Math.abs(current.width - previous.width) < .5;
      previous = current;
      return isStable;
    }).toBe(true);
    return current!;
  }
  const initial = await stablePreviewBox();
  const handle = page.getByRole('button', { name: `Open browser preview: ${BROWSER_TAB_TITLE}` });
  await handle.focus();
  await handle.press('ArrowLeft');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('asideBrowserPreviewPosition'))).not.toBeNull();
  const moved = await stablePreviewBox();
  expect(Math.round(moved.x - initial.x)).toBe(-20);
  await page.reload();
  await expect(preview).toBeVisible();
  const restored = await stablePreviewBox();
  expect({ x: Math.round(restored.x - moved.x), y: Math.round(restored.y - moved.y) }).toEqual({ x: 0, y: 0 });
  const minimizeBrowser = page.getByRole('button', { name: 'Minimize browser preview' });
  if (await minimizeBrowser.isVisible()) await minimizeBrowser.click();
  await expect(page.getByRole('button', { name: 'Expand browser preview' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Restore browser preview' }).click();
  await page.getByRole('button', { name: 'Expand browser preview' }).click();
  const browser = page.getByRole('dialog', { name: 'Browser' });
  await expect(browser).toBeVisible();
  await browser.getByRole('button', { name: 'Close browser', exact: true }).click();
  await page.getByRole('button', { name: 'Close browser preview', exact: true }).click();
  await expect(preview).toHaveCount(0);
});

test('files menu opens a real artifact preview and settings theme persists', async ({ page }) => {
  await page.goto(`/c/${SESSION_A}`);
  const minimizeBrowser = page.getByRole('button', { name: 'Minimize browser preview' });
  if (await minimizeBrowser.isVisible()) await minimizeBrowser.click();
  const drawerButton = page.getByRole('button', { name: 'Open conversations' });
  if (await drawerButton.isVisible()) await drawerButton.click();
  const sidebar = page.getByRole('complementary', { name: 'Conversations' });
  await sidebar.getByRole('button', { name: 'Options for Alpha conversation' }).click();
  await page.getByRole('menuitem', { name: 'Files & outputs' }).click();
  const files = page.getByRole('dialog', { name: 'Files' });
  await files.getByRole('button', { name: /result\.txt/ }).click();
  await expect(files).toContainText('E2E file content');
  await page.keyboard.press('Escape');
  await expect(files).toBeHidden();

  if (await drawerButton.isVisible()) await drawerButton.click();
  await page.getByRole('button', { name: /Settings/ }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const darkMode = settings.getByRole('switch', { name: 'Dark mode' });
  await darkMode.click();
  await expect(darkMode).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('asideTheme'))).toBe('dark');
});

test('Files retries a failed listing and previews MP3 and MP4', async ({ page, mockAside }) => {
  const base = `/api/native/files/sessions/${SESSION_A}/artifacts`;
  const media = ['sample.mp3', 'sample.mp4'];
  let requestCount = 0;
  mockAside.allowConsoleError(/^Button failed to load, iconName = (invalid|pip|airplay)-placard, layoutTraits = \[MacOSLayoutTraits Inline\], src = blob:/);
  await page.route('**' + base, route => {
    requestCount += 1;
    if (requestCount === 1) return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    return route.fulfill({ json: { items: media.map(name => ({
      name, path: 'artifacts/' + name, absolutePath: '/tmp/' + name, bytes: 12, mtime: 1, kind: 'binary',
    })) } });
  });
  await page.route('**' + base + '/artifacts/*', route => route.fulfill({ status: 204 }));
  await page.goto(`/c/${SESSION_A}`);
  const minimizeBrowser = page.getByRole('button', { name: 'Minimize browser preview' });
  if (await minimizeBrowser.isVisible()) await minimizeBrowser.click();
  const drawerButton = page.getByRole('button', { name: 'Open conversations' });
  if (await drawerButton.isVisible()) await drawerButton.click();
  await page.getByRole('button', { name: 'Options for Alpha conversation' }).click();
  await page.getByRole('menuitem', { name: 'Files & outputs' }).click();
  const files = page.getByRole('dialog', { name: 'Files' });
  await expect(files.getByRole('alert')).toContainText('Could not load files.');
  await expect(files.getByText('No output files yet.')).toHaveCount(0);
  await files.getByRole('button', { name: 'Try again' }).click();
  for (const [index, name] of media.entries()) {
    await files.getByRole('button', { name: new RegExp(name.replace('.', '\\.')) }).click();
    await expect(files.locator(index === 0 ? 'audio[controls]' : 'video[controls][playsinline]')).toHaveAttribute('src', base + '/artifacts/' + name);
  }
  await expect(files.getByText('This file cannot be previewed here.')).toHaveCount(0);
});
