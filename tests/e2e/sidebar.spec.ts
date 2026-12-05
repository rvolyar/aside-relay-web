import { test, expect, SESSION_A, SESSION_B } from './fixture';

async function openConversations(page: import('@playwright/test').Page) {
  const drawerButton = page.getByRole('button', { name: 'Open conversations' });
  if (await drawerButton.isVisible()) await drawerButton.click();
  return page.getByRole('complementary', { name: 'Conversations' });
}

test.beforeEach(async ({ page }) => {
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('article', { name: 'Response' })).toBeVisible();
});

test('mobile drawer slides with a native transform and restores focus on close', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-webkit', 'The desktop sidebar is always visible.');
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const drawer = this.closest('dialog[aria-label="Conversation menu"]');
      if (drawer && this.hasAttribute('data-dialog-surface') && keyframes && 'transform' in keyframes) {
        drawer.setAttribute('data-animated-transform', '');
      }
      return animate.call(this, keyframes, options);
    };
  });

  const open = page.getByRole('button', { name: 'Open conversations' });
  await open.tap();
  const drawer = page.getByRole('dialog', { name: 'Conversation menu' });
  const close = drawer.getByRole('button', { name: 'Close conversations' });
  await expect(drawer).toHaveAttribute('data-animated-transform', '');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(open).toBeFocused();
});

test('mobile drawer has project headings and the saved chat limit on reopen', async ({ page, mockAside }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-webkit', 'The desktop sidebar is always visible.');
  mockAside.preferences.sidebarRecentChatLimit = '3';
  let releaseProjects = () => {};
  const pending = new Promise<void>(resolve => { releaseProjects = resolve; });
  await page.route('**/api/native/projects', async route => {
    await pending;
    await route.fallback();
  });
  const metadata = Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/native/projects')),
    page.waitForResponse(response => response.url().endsWith('/api/native/workspace/preferences')),
  ]);
  await page.reload();
  const sidebar = await openConversations(page);
  try {
    await expect(sidebar.getByRole('status')).toHaveText('Loading conversations…');
    await expect(sidebar.locator('button[data-session-id]')).toHaveCount(0);
  } finally { releaseProjects(); }
  await metadata;
  await expect(sidebar.getByRole('heading', { name: 'No project', exact: true })).toBeVisible();
  const rows = sidebar.locator('button[data-session-id]');
  await expect(rows).toHaveCount(4);
  const initialRequests = mockAside.calls.filter(call => call.path === '/api/native/projects' || call.path === '/api/native/workspace/preferences').length;

  await sidebar.getByRole('button', { name: 'Close conversations' }).tap();
  await expect(sidebar).toHaveCount(0);
  await openConversations(page);
  await expect(sidebar.getByRole('heading', { name: 'No project', exact: true })).toBeVisible();
  await expect(rows).toHaveCount(4);
  expect(mockAside.calls.filter(call => call.path === '/api/native/projects' || call.path === '/api/native/workspace/preferences')).toHaveLength(initialRequests);
});

test('native-only conversation options load pin details from the real details contract', async ({ page, mockAside }) => {
  const title = 'Native-only conversation';
  const id = 'nativeonlysession01';
  mockAside.sessions.unshift({ ...mockAside.sessions[0], id, title, isPinned: true, pinned: true });
  await page.route('**/api/sessions?*', route => {
    const items = mockAside.sessions.filter(session => session.id !== id);
    return route.fulfill({ json: { items, total: items.length, matched: items.length } });
  });
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all', exact: true }).click();
  await sidebar.getByRole('button', { name: `Options for ${title}`, exact: true }).click();
  await expect.poll(() => mockAside.calls.some(call => call.path === `/api/sessions/${id}/details`)).toBe(true);
  await expect(page.getByRole('menuitem', { name: 'Unpin conversation', exact: true })).toBeVisible();
});

test('show all sends server-side status and search filters', async ({ page, mockAside }) => {
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all' }).click();
  await sidebar.getByRole('button', { name: 'Filter by status' }).click();
  await page.getByRole('menu', { name: 'Statuses' }).getByRole('menuitemcheckbox', { name: 'Needs attention' }).click();
  await page.keyboard.press('Escape');
  await expect(sidebar.getByText('Bravo conversation')).toBeVisible();
  await expect(sidebar.getByText('Alpha conversation')).toHaveCount(0);

  await sidebar.getByRole('textbox', { name: 'Search conversations' }).fill('bravo');
  await expect.poll(() => mockAside.calls.some(call => call.path.includes('/api/native/sessions?') && call.path.includes('status=suspended') && call.path.includes('q=bravo'))).toBe(true);
});

test('lists chats without a No project heading when there are no projects', async ({ page }) => {
  await page.route('**/api/native/projects', route => route.fulfill({ json: { items: [] } }));
  await page.reload();
  await expect(page.getByRole('article', { name: 'Response' })).toBeVisible();
  const sidebar = await openConversations(page);
  await expect(sidebar.getByText('Alpha conversation')).toBeVisible();
  await expect(sidebar.getByRole('heading', { name: 'No project', exact: true })).toHaveCount(0);

  await sidebar.getByRole('button', { name: 'Show all' }).click();
  await expect(sidebar.getByText('Echo conversation')).toBeVisible();
  await expect(sidebar.getByRole('heading', { name: 'No project', exact: true })).toHaveCount(0);
});

test('groups by project and combines project and status checklists', async ({ page, mockAside }) => {
  mockAside.sessions[0].projectId = 'project-one-01';
  mockAside.sessions[1].projectId = 'project-two-02';
  mockAside.sessions[2].projectId = 'project-three-03';
  await page.route('**/api/native/projects', route => route.fulfill({ json: { items: [
    { id: 'project-one-01', name: 'Camping trip' },
    { id: 'project-two-02', name: 'Home projects' },
    { id: 'project-three-03', name: 'Studio' },
  ] } }));
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all' }).click();
  await expect(sidebar.getByRole('heading', { name: 'Camping trip' })).toBeVisible();
  await expect(sidebar.getByRole('heading', { name: 'Home projects' })).toBeVisible();
  await expect(sidebar.getByRole('heading', { name: 'Studio' })).toBeVisible();

  const filter = sidebar.getByRole('button', { name: 'Filter by project' });
  await filter.click();
  const projects = page.getByRole('menu', { name: 'Projects' });
  await projects.getByRole('menuitemcheckbox', { name: 'Camping trip' }).click();
  await projects.getByRole('menuitemcheckbox', { name: 'Home projects' }).click();
  await projects.getByRole('menuitemcheckbox', { name: 'No project' }).click();
  await expect(projects.getByRole('menuitemcheckbox', { name: 'Camping trip' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(filter).toBeFocused();
  await expect(filter).toHaveText('3 projects');

  await sidebar.getByRole('button', { name: 'Filter by status' }).click();
  const statuses = page.getByRole('menu', { name: 'Statuses' });
  await statuses.getByRole('menuitemcheckbox', { name: 'Needs attention' }).click();
  await statuses.getByRole('menuitemcheckbox', { name: 'Completed' }).click();
  await page.keyboard.press('Escape');
  await expect.poll(() => mockAside.calls.some(call => {
    const url = new URL(call.path, 'http://localhost');
    return url.pathname === '/api/native/sessions'
      && url.searchParams.getAll('projectId').join(',') === 'project-one-01,project-two-02'
      && url.searchParams.getAll('status').join(',') === 'suspended,idle'
      && url.searchParams.get('noProject') === 'true';
  })).toBe(true);
  await expect(sidebar.getByText('Alpha conversation')).toBeVisible();
  await expect(sidebar.getByText('Bravo conversation')).toBeVisible();
  await expect(sidebar.getByRole('heading', { name: 'No project', exact: true })).toBeVisible();
  await expect(sidebar.getByText('Delta conversation')).toBeVisible();
  await expect(sidebar.getByRole('heading', { name: 'Studio' })).toHaveCount(0);
});

test('pinned toggle is keyboard accessible and preserves unread pinned conversations', async ({ page, mockAside }) => {
  mockAside.sessions[1].isPinned = true;
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all' }).click();
  await expect(sidebar.getByText('Alpha conversation')).toBeVisible();
  const pinned = sidebar.getByRole('checkbox', { name: 'Show pinned conversations' });
  await expect(pinned).toBeChecked();
  await pinned.focus();
  await pinned.press('Space');
  await expect(pinned).not.toBeChecked();
  await expect(sidebar.getByText('Alpha conversation')).toHaveCount(0);
  await expect(sidebar.getByText('Bravo conversation')).toBeVisible();
});

test('session menu performs optimistic pin, rename, unread, and archive actions', async ({ page, mockAside }) => {
  const sidebar = await openConversations(page);
  const releasePin = mockAside.holdNextRequest('PATCH', `/api/sessions/${SESSION_B}`);
  await sidebar.getByRole('button', { name: 'Options for Bravo conversation' }).click();
  let menu = page.getByRole('menu', { name: 'Conversation options' });
  await menu.getByRole('menuitem', { name: 'Pin conversation' }).click();
  try {
    await sidebar.getByRole('button', { name: 'Options for Bravo conversation' }).click();
    await expect(page.getByRole('menuitem', { name: 'Unpin conversation' })).toBeVisible();
  } finally { releasePin(); }
  await expect.poll(() => mockAside.calls.some(call => call.method === 'PATCH' && call.path === `/api/sessions/${SESSION_B}` && Reflect.get(call.body as object, 'isPinned') === true)).toBe(true);
  await page.keyboard.press('Escape');

  await sidebar.getByRole('button', { name: 'Options for Bravo conversation' }).click();
  menu = page.getByRole('menu', { name: 'Conversation options' });
  await menu.getByRole('menuitem', { name: 'Rename' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename conversation' });
  await rename.getByRole('textbox', { name: 'Conversation name' }).fill('Renamed conversation');
  await rename.getByRole('button', { name: 'Save' }).click();
  await expect(sidebar.getByText('Renamed conversation')).toBeVisible();

  const releaseRead = mockAside.holdNextRequest('POST', `/api/native/sessions/${SESSION_B}/read`);
  await sidebar.getByRole('button', { name: 'Options for Renamed conversation' }).click();
  menu = page.getByRole('menu', { name: 'Conversation options' });
  await menu.getByRole('menuitem', { name: 'Mark as read' }).click();
  try {
    await sidebar.getByRole('button', { name: 'Options for Renamed conversation' }).click();
    await expect(page.getByRole('menuitem', { name: 'Mark as unread' })).toBeVisible();
  } finally { releaseRead(); }
  await expect.poll(() => mockAside.calls.some(call => call.path === `/api/native/sessions/${SESSION_B}/read`)).toBe(true);
  await page.keyboard.press('Escape');

  const releaseArchive = mockAside.holdNextRequest('POST', `/api/native/sessions/${SESSION_B}/archive`);
  await sidebar.getByRole('button', { name: 'Options for Renamed conversation' }).click();
  menu = page.getByRole('menu', { name: 'Conversation options' });
  await menu.getByRole('menuitem', { name: 'Archive' }).click();
  try { await expect(sidebar.getByText('Renamed conversation')).toHaveCount(0); }
  finally { releaseArchive(); }
  await expect.poll(() => mockAside.calls.some(call => call.path === `/api/native/sessions/${SESSION_B}/archive`)).toBe(true);
});

test('a delayed old page cannot append after the status filter changes', async ({ page, mockAside }) => {
  for (let index = 0; index < 55; index += 1) mockAside.sessions.push({ ...mockAside.sessions[2], id: `history${String(index).padStart(8, '0')}`, title: `History ${index}`, isPinned: false, pinned: false, mtime: Date.now() / 1000 - 300 - index });
  await page.reload();
  const release = mockAside.holdNextNativePage(50);
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all' }).click();
  await expect(sidebar.getByText('History 0')).toBeVisible();
  const scroller = sidebar.locator('[data-virtuoso-scroller="true"]');
  const showMore = sidebar.getByRole('button', { name: 'Show more' });
  await expect.poll(async () => {
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
    return showMore.count();
  }).toBe(1);
  await sidebar.getByRole('button', { name: 'Show more' }).click();
  await sidebar.getByRole('button', { name: 'Filter by status' }).click();
  await page.getByRole('menu', { name: 'Statuses' }).getByRole('menuitemcheckbox', { name: 'Needs attention' }).click();
  await page.keyboard.press('Escape');
  release();

  await expect(sidebar.getByText('Bravo conversation')).toBeVisible();
  await expect(sidebar.getByText('History 50')).toHaveCount(0);
});

test('failed read and archive mutations roll optimistic state back', async ({ page, mockAside }) => {
  mockAside.sessions.find(session => session.id === SESSION_B)!.unread = false;
  mockAside.nativeUnreadOverrides.set(SESSION_B, true);
  await page.reload();
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all' }).click();
  await expect(sidebar.getByText('Bravo conversation')).toBeVisible();
  const options = () => sidebar.getByRole('button', { name: 'Options for Bravo conversation' });

  const releaseRead = mockAside.holdNextRequest('POST', `/api/native/sessions/${SESSION_B}/read`, 503);
  await options().click();
  await page.getByRole('menuitem', { name: 'Mark as read' }).click();
  await options().click();
  await expect(page.getByRole('menuitem', { name: 'Mark as unread' })).toBeVisible();
  await page.keyboard.press('Escape');
  const releaseReadRefresh = mockAside.holdNativeRefreshes();
  releaseRead();
  try {
    await expect(page.getByRole('alert')).toContainText("Couldn't update the conversation");
    await page.getByRole('button', { name: 'Dismiss notification' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await options().click();
    await expect(page.getByRole('menuitem', { name: 'Mark as read' })).toBeVisible();
    await page.keyboard.press('Escape');
  } finally { releaseReadRefresh(); }

  const releaseArchive = mockAside.holdNextRequest('POST', `/api/native/sessions/${SESSION_B}/archive`, 503);
  await options().click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await expect(sidebar.getByText('Bravo conversation')).toHaveCount(0);
  const releaseArchiveRefresh = mockAside.holdNativeRefreshes();
  releaseArchive();
  try {
    await expect(page.getByRole('alert')).toContainText("Couldn't update the conversation");
    await expect(sidebar.getByText('Bravo conversation')).toBeVisible();
  } finally { releaseArchiveRefresh(); }
});

test('failed unarchive restores an archived-only row', async ({ page, mockAside }) => {
  mockAside.sessions.find(session => session.id === SESSION_B)!.archived = false;
  mockAside.nativeArchivedOverrides.set(SESSION_B, true);
  await page.reload();
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all' }).click();
  await sidebar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(sidebar.getByText('Bravo conversation')).toBeVisible();

  const release = mockAside.holdNextRequest('POST', `/api/native/sessions/${SESSION_B}/unarchive`, 503);
  await sidebar.getByRole('button', { name: 'Options for Bravo conversation' }).click();
  await page.getByRole('menuitem', { name: 'Unarchive' }).click();
  await expect(sidebar.getByText('Bravo conversation')).toHaveCount(0);
  const releaseRefresh = mockAside.holdNativeRefreshes();
  release();
  try {
    await expect(page.getByRole('alert')).toContainText("Couldn't update the conversation");
    await expect(sidebar.getByText('Bravo conversation')).toBeVisible();
  } finally { releaseRefresh(); }
});

test('success toast preserves the dark theme and layout, then dismisses itself', async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('asideTheme', 'dark'));
  await page.reload();
  const sidebar = await openConversations(page);
  const header = page.locator('main[aria-label="Chat"] header').first();
  const before = await header.boundingBox();
  expect(before).not.toBeNull();

  await sidebar.getByRole('button', { name: 'Options for Bravo conversation' }).click();
  await page.getByRole('menuitem', { name: 'Mark as read' }).click();
  const toast = page.getByRole('status').filter({ hasText: 'Marked as read.' });
  await expect(toast).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const themeColor = await page.locator('meta[name="theme-color"]').getAttribute('content');
  const canvas = await page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--canvas').trim());
  expect(themeColor).toBe(canvas);
  const during = await header.boundingBox();
  expect(during).toEqual(before);
  await expect(toast).toHaveCount(0, { timeout: 4_500 });
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', canvas);
  expect(await header.boundingBox()).toEqual(before);
});

test('clicking away dismisses a toast and activates the underlying control', async ({ page, isMobile }) => {
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Options for Bravo conversation' }).click();
  await page.getByRole('menuitem', { name: 'Mark as read' }).click();
  const toast = page.getByRole('status').filter({ hasText: 'Marked as read.' });
  await expect(toast).toBeVisible();

  const showAll = sidebar.getByRole('button', { name: 'Show all', exact: true });
  if (isMobile) await showAll.tap();
  else await showAll.click();

  await expect(toast).toHaveCount(0, { timeout: 1_500 });
  await expect(sidebar.getByRole('button', { name: 'Show recent', exact: true })).toBeVisible();
});

test('a conversation can move to Archive and be deleted after confirmation', async ({ page, mockAside }) => {
  const sidebar = await openConversations(page);
  await sidebar.getByRole('button', { name: 'Show all' }).click();
  const options = sidebar.getByRole('button', { name: 'Options for Bravo conversation' });
  await options.click();
  await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
  await expect(page.getByText('Conversation archived.')).toBeVisible();
  await expect(options).toHaveCount(0);
  await sidebar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(options).toBeVisible();
  await options.click();
  await page.getByRole('menuitem', { name: 'Delete conversation' }).click();

  const confirmation = page.getByRole('dialog', { name: 'Delete conversation?' });
  await expect(confirmation).toContainText('Bravo conversation');
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  expect(mockAside.calls.some(call => call.method === 'DELETE')).toBe(false);
  await options.click();
  await page.getByRole('menuitem', { name: 'Delete conversation' }).click();
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Conversation deleted.')).toBeVisible();
  await expect.poll(() => mockAside.sessions.some(session => session.id === SESSION_B)).toBe(false);
});
