import { expect, SESSION_A, test } from './fixture';

test('opens an archived conversation from a highlighted message match', async ({ page, mockAside }) => {
  const id = 'archivedsearch01';
  const title = 'Record shopping';
  const archived = { ...mockAside.sessions[0], id, title, archived: true };
  mockAside.sessions.push(archived);
  mockAside.messages.set(id, [
    { seq: 0, ts: 1_800_000_000_000, role: 'user', blocks: [{ type: 'text', text: 'Find an Olivia Rodrigo CD.' }] },
  ]);
  await page.route(url => url.pathname === '/api/native/sessions' && url.searchParams.has('q'), route => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get('archived')).toBe('include');
    return route.fulfill({ json: {
      items: [{ ...archived, searchSnippet: ['Find an ', 'Olivia Rodrigo', ' CD.'] }],
      nextCursor: null,
    } });
  });
  await page.goto(`/c/${SESSION_A}`);
  const drawer = page.getByRole('button', { name: 'Open conversations' });
  if (await drawer.isVisible()) await drawer.click();
  const sidebar = page.getByRole('complementary', { name: 'Conversations' });
  await sidebar.getByRole('textbox', { name: 'Search conversations' }).fill('Olivia Rodrigo');
  const hit = sidebar.getByRole('button', { name: /^Record shopping/ });
  await expect(hit.getByText('Olivia Rodrigo', { exact: true })).toHaveJSProperty('tagName', 'MARK');
  await expect(hit.getByRole('img', { name: 'Archived chat' })).toBeVisible();
  await hit.click();
  await expect(page).toHaveURL(`/c/${id}`);
  await expect(page.getByRole('main', { name: 'Chat' }).getByText('Find an Olivia Rodrigo CD.', { exact: true })).toBeVisible();
});
