import type { Locator, Page } from '@playwright/test';
import { expect, SESSION_A, test } from '../fixture';

test.use({ serviceWorkers: 'block', actionTimeout: 6_000 });

const { Buffer } = globalThis as typeof globalThis & { Buffer: { from(text: string): Uint8Array } };

const documents = [
  ['Résumé 東京.pdf', 'application/pdf'],
  ['Budget review.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['Forecast, v2.csv', 'text/csv'],
  ['Meeting audio.mp3', 'audio/mpeg'],
  ['Field recording.wav', 'audio/wav'],
  ['Phone walkthrough.mov', 'video/quicktime'],
  ['Portrait.heic', 'image/heic'],
] as const;
const flows = ['picker-submit', 'paste-submit', 'items-only', 'drop-then-remove',
  'failed-then-retry', 'remove-during-upload', 'draft-scoping', 'mixed-batch'] as const;

async function transfer(target: Locator, event: 'paste' | 'drop', name: string, mimeType: string, itemsOnly = false) {
  return target.evaluate((element, { event, name, mimeType, itemsOnly }) => {
    const data = new DataTransfer();
    data.items.add(new File(['synthetic file'], name, { type: mimeType, lastModified: 0 }));
    if (itemsOnly) Object.defineProperty(data, 'files', { value: [] });
    const input = event === 'paste'
      ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
      : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
    return !element.dispatchEvent(input);
  }, { event, name, mimeType, itemsOnly });
}

async function selectConversation(page: Page, title: string) {
  const open = page.getByRole('button', { name: 'Open conversations' });
  if (await open.isVisible()) await open.click();
  await page.getByRole('button', { name: new RegExp('^' + title + '(?: |$)') }).click();
}

for (const [formatIndex, [name, mimeType]] of documents.entries()) {
  for (const [flowIndex, flow] of flows.entries()) {
    const id = 1 + formatIndex * flows.length + flowIndex;
    test(`AUD-A${String(id).padStart(3, '0')} ${flow} with ${name}`, async ({ page, mockAside, isMobile }) => {
      mockAside.tabs = [];
      const uploads: string[] = [];
      let completeUpload = () => {};
      const pending = new Promise<void>(resolve => { completeUpload = resolve; });
      const img = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>';
      mockAside.allowConsoleError(/(?:failed to load resource|status of 503)/i);
      await page.route('**/api/upload/upload-portrait', route => route.fulfill({ contentType: 'image/svg+xml', body: img }));
      await page.route('**/api/upload', async route => {
        const filename = decodeURIComponent(route.request().headers()['x-filename']);
        uploads.push(filename);
        if (flow === 'failed-then-retry' && uploads.length === 1) return route.fulfill({ status: 503, json: { detail: 'Upload unavailable.' } });
        if (flow === 'remove-during-upload') await pending;
        const portrait = filename === 'Portrait.heic';
        const uploadId = portrait ? 'upload-portrait' : `upload-${uploads.length}`;
        return route.fulfill({ json: { id: uploadId, name: portrait ? 'Portrait.jpg' : filename,
          mime: portrait ? 'image/jpeg' : filename === 'Companion note.txt' ? 'text/plain' : mimeType, bytes: 14, url: '/api/upload/' + uploadId } }).catch(() => {});
      });

      await page.goto('/c/' + SESSION_A);
      const draft = page.locator('#draft');
      await draft.fill('Keep this context.');
      const picker = page.locator('input[type=file]').first();
      const payload = { name, mimeType, buffer: Buffer.from('synthetic file') };
      const renderedName = name === 'Portrait.heic' ? 'Portrait.jpg' : name;
      const remove = page.getByRole('button', { name: 'Remove ' + renderedName, exact: true });
      const removePending = page.getByRole('button', { name: 'Remove ' + name, exact: true });
      const send = page.getByRole('button', { name: 'Send message', exact: true });
      const deliveries = () => mockAside.socketMessages.filter(message => message.op === 'continue' || message.op === 'run');

      if (flow === 'picker-submit' || flow === 'failed-then-retry' || flow === 'remove-during-upload' || flow === 'draft-scoping') {
        await picker.setInputFiles(payload);
      } else if (flow === 'mixed-batch') {
        await picker.setInputFiles([payload, { name: 'Companion note.txt', mimeType: 'text/plain', buffer: Buffer.from('companion note') }]);
      } else {
        const drop = flow === 'drop-then-remove';
        expect(await transfer(drop ? page.locator('#composer form') : draft, drop ? 'drop' : 'paste', name, mimeType, flow === 'items-only')).toBe(true);
      }

      if (flow === 'remove-during-upload') {
        try {
          await expect.poll(() => uploads.length).toBe(1);
          await expect(send).toBeDisabled();
          await removePending.click();
        } finally { completeUpload(); }
        await expect(removePending).toHaveCount(0);
        await expect(remove).toHaveCount(0);
      } else {
        if (flow === 'failed-then-retry') {
          await expect(page.getByText('Remove failed attachments before sending.')).toBeVisible();
          await expect(send).toBeDisabled();
          await removePending.click();
          await expect(removePending).toHaveCount(0);
          await picker.setInputFiles(payload);
        }
        await expect(remove).toBeVisible();
        await expect(send).toBeEnabled();

        if (flow === 'draft-scoping') {
          await selectConversation(page, 'Bravo conversation');
          await expect(page).toHaveURL('/c/sessionbravo02');
          await expect(remove).toHaveCount(0);
          await expect(draft).toHaveValue('');
          await selectConversation(page, 'Alpha conversation');
          await expect(remove).toBeVisible();
        } else if (flow === 'drop-then-remove') {
          await remove.click();
          await expect(remove).toHaveCount(0);
        } else {
          if (flow === 'mixed-batch') await expect(page.getByRole('button', { name: 'Remove Companion note.txt', exact: true })).toBeVisible();
          if (isMobile) await send.tap();
          else await send.click();
          await expect(page.getByText('Streamed assistant reply.')).toBeVisible();
          expect(deliveries()).toHaveLength(1);
          expect(deliveries()[0]).toMatchObject({ prompt: 'Keep this context.', attachments: flow === 'mixed-batch'
            ? [{ name: renderedName }, { name: 'Companion note.txt' }] : [{ name: renderedName }] });
          await expect(remove).toHaveCount(0);
          await expect(draft).toHaveValue('');
          return;
        }
      }
      await expect(draft).toHaveValue('Keep this context.');
      expect(deliveries()).toHaveLength(0);
      expect(uploads).toEqual([name]);
    });
  }
}
