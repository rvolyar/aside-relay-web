import { expect, SESSION_A, test } from './fixture';

test('removing an attachment with a pointer keeps the draft focused until activation', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  await page.route('**/api/upload', route => route.fulfill({
    json: { id: 'notes', name: 'notes.csv', mime: 'text/csv', bytes: 14, url: '/api/upload/notes' },
  }));
  await page.goto('/c/' + SESSION_A);
  const draft = page.locator('#draft');
  await draft.fill('Keep this context.');
  await draft.evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(['example,column'], 'notes.csv', { type: 'text/csv', lastModified: 0 }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const remove = page.getByRole('button', { name: 'Remove notes.csv', exact: true });
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await expect(draft).toBeFocused();
  await remove.click({ trial: true });
  const bounds = await remove.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2);
  await page.mouse.down();
  try {
    await expect(draft).toBeFocused();
  } finally {
    await page.mouse.up();
  }
  await expect(remove).toHaveCount(0);
  await expect(draft).toHaveValue('Keep this context.');
});
