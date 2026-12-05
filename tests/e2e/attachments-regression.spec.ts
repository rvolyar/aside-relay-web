import { test, expect, SESSION_A } from './fixture';

const RELATIVE_IMAGE_PATH = 'tmp/image.webp';
const IMAGE_API_PATH = `/api/sessions/${SESSION_A}/file/${RELATIVE_IMAGE_PATH}`;
const IMAGE_BODY = '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"><rect width="3" height="2" fill="red"/></svg>';

test('HEIC uploads use the converted JPEG preview and can be sent', async ({ page }) => {
  const filename = 'portrait-stripes.heic';
  const previewUrl = '/api/upload/converted-photo.jpg';
  await page.route('**/api/upload', async route => {
    expect(decodeURIComponent(route.request().headers()['x-filename'])).toBe(filename);
    await route.fulfill({ json: { id: 'converted-photo.jpg', name: 'portrait-stripes.jpg', mime: 'image/jpeg', bytes: 8, url: previewUrl } });
  });
  await page.route(`**${previewUrl}`, route => route.fulfill({ contentType: 'image/svg+xml', body: IMAGE_BODY }));

  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  const picker = page.locator('input[type=file]').first();
  await expect(picker).toHaveAttribute('accept', /\.heic/);
  await picker.setInputFiles(`tests/fixtures/${filename}`);

  const image = page.getByRole('img', { name: 'portrait-stripes.jpg' });
  await expect(image).toHaveAttribute('src', previewUrl);
  await expect.poll(() => image.evaluate(element => element instanceof HTMLImageElement ? element.naturalWidth : 0)).toBe(3);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
});

test('relative Markdown image loads through the session file API and keeps its URL when expanded', async ({ page, mockAside }) => {
  mockAside.messages.get(SESSION_A)?.push({
    seq: 2,
    role: 'assistant',
    blocks: [{ type: 'text', text: `![Relative image](${RELATIVE_IMAGE_PATH})` }],
    ts: Date.now(),
    responseId: 'relative-image-response',
    model: 'gpt-6.1-sol',
    provider: 'openai-codex',
  });
  await page.route(`**${IMAGE_API_PATH}`, route => route.fulfill({
    status: 200,
    contentType: 'image/svg+xml',
    body: IMAGE_BODY,
  }));

  await page.goto(`/c/${SESSION_A}`);
  const image = page.getByRole('img', { name: 'Relative image' });
  await expect(image).toHaveAttribute('src', IMAGE_API_PATH);
  await expect.poll(() => image.evaluate(element => element instanceof HTMLImageElement ? element.naturalWidth : 0)).toBeGreaterThan(0);

  const minimizeBrowser = page.getByRole('button', { name: 'Minimize browser preview' });
  if (await minimizeBrowser.isVisible()) await minimizeBrowser.click();
  await image.click();
  const expandedImage = page.getByRole('img', { name: 'Expanded attachment' });
  await expect(expandedImage).toHaveAttribute('src', IMAGE_API_PATH);
  await expect.poll(() => expandedImage.evaluate(element => element instanceof HTMLImageElement ? element.naturalWidth : 0)).toBeGreaterThan(0);
});

test('queued PDF renders as a named file link instead of an image', async ({ page, mockAside }) => {
  const pdfUrl = '/api/upload/queued-report.pdf';
  mockAside.followups.set(SESSION_A, [{
    id: 'queued-pdf',
    prompt: 'Review the queued report.',
    attachments: [{ id: 'queued-pdf-file', name: 'queued-report.pdf', mime: 'application/pdf', bytes: 1_024, url: pdfUrl }],
    status: 'queued',
  }]);

  await page.goto(`/c/${SESSION_A}`);
  const queuedMessage = page.getByRole('article', { name: 'Queued message 1' });
  const fileLink = queuedMessage.getByRole('link', { name: 'queued-report.pdf' });
  await expect(fileLink).toHaveAttribute('href', pdfUrl);
  await expect(queuedMessage.getByRole('img')).toHaveCount(0);
});

test('sidebar shows ten recent conversations when no preference is stored', async ({ page, mockAside }) => {
  delete mockAside.preferences.sidebarRecentChatLimit;
  const referenceSession = mockAside.sessions[1];
  const oldestSession = mockAside.sessions[mockAside.sessions.length - 1];
  Array.from({ length: 8 }, (_, index) => index + 1).forEach(index => {
    mockAside.sessions.push({
      ...referenceSession,
      id: `recent-regression-${index}`,
      title: `Recent regression ${index}`,
      isPinned: false,
      pinned: false,
      unread: false,
      status: 'idle',
      statusLabel: 'Completed',
      suspensionKind: undefined,
      mtime: oldestSession.mtime - index,
    });
  });

  await page.goto(`/c/${SESSION_A}`);
  const openConversations = page.getByRole('button', { name: 'Open conversations' });
  const conversations = page.getByRole('complementary', { name: 'Conversations' });
  if (await openConversations.isVisible()) {
    await openConversations.click();
  } else {
    await conversations.locator('[data-virtuoso-scroller]').evaluate(element => element.scrollTo(0, element.scrollHeight));
  }
  await expect(conversations.getByRole('button', { name: 'Recent regression 6', exact: true })).toBeVisible();
  await expect(conversations.getByRole('button', { name: 'Recent regression 7', exact: true })).toHaveCount(0);
  await expect(conversations.getByRole('button', { name: 'Show all', exact: true })).toBeVisible();
});

for (const { format, tag } of [{ format: 'MP3', tag: 'audio' }, { format: 'MP4', tag: 'video' }]) {
  test(`local ${format} links open an in-chat player and preserve the conversation`, async ({ page, mockAside }) => {
    const file = `artifacts/sample.${format.toLowerCase()}`;
    const mediaPath = `/api/sessions/${SESSION_A}/file/${file}`;
    mockAside.messages.get(SESSION_A)?.push({
      seq: 2,
      role: 'assistant',
      blocks: [{ type: 'text', text: `[Local clip](${mediaPath}) · [Relative clip](${file}) · [External clip](https://example.com/${file})` }],
      ts: Date.now(),
    });
    // Headless WebKit can fail to load its own controls' icon blobs for mock media.
    mockAside.allowConsoleError(/^Button failed to load, iconName = (invalid|pip|airplay)-placard, layoutTraits = \[MacOSLayoutTraits Inline\], src = blob:/);
    await page.route(`**${mediaPath}`, route => route.fulfill({ status: 204 }));
    await page.goto(`/c/${SESSION_A}`);
    await expect(page.getByRole('link', { name: 'External clip' })).toHaveAttribute('target', '_blank');

    for (const title of ['Local clip', 'Relative clip']) {
      await page.getByRole('link', { name: title }).click();
      const player = page.getByRole('dialog', { name: title });
      const media = player.locator(tag);
      await expect(media).toHaveAttribute('src', mediaPath);
      if (tag === 'video') {
        await expect(media).toHaveAttribute('playsinline', '');
        await expect(player.locator('video[controls]')).toHaveCount(0);
        await media.evaluate((video: HTMLVideoElement) => {
          let paused = true;
          Object.defineProperty(video, 'paused', { get: () => paused });
          video.play = async () => { paused = false; video.dispatchEvent(new Event('play')); };
          video.pause = () => { paused = true; video.dispatchEvent(new Event('pause')); };
        });
        const pageCount = page.context().pages().length;
        await player.getByRole('button', { name: 'Play video' }).click();
        await player.getByRole('button', { name: 'Pause video' }).click();
        await expect(player.getByRole('button', { name: 'Play video' })).toBeVisible();
        expect(page.context().pages()).toHaveLength(pageCount);
        await page.mouse.click(8, 120);
        await expect(player).toBeVisible();
      } else {
        await expect(player.locator('audio[controls]')).toHaveCount(1);
      }
      const download = player.getByRole('link', { name: `Download ${format}` });
      await expect(download).toHaveAttribute('href', mediaPath);
      await expect(download).toHaveAttribute('target', '_blank');
      await expect(page).toHaveURL(new RegExp(`/c/${SESSION_A}$`));
      await media.dispatchEvent('error');
      await expect(player.getByRole('status')).toContainText(`Could not play this ${tag} here.`);
      await player.getByRole('button', { name: 'Close' }).click();
      await expect(player).toBeHidden();
    }
  });
}

test('the iOS Home Screen app saves an MP4 through the share sheet without leaving the preview', async ({ page, mockAside }) => {
  const mediaPath = `/api/sessions/${SESSION_A}/file/artifacts/Sample%20clip.mp4`;
  mockAside.messages.get(SESSION_A)?.push({
    seq: 2, role: 'assistant', ts: Date.now(),
    blocks: [{ type: 'text', text: `[Sample clip](${mediaPath})` }],
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    Object.defineProperty(navigator, 'share', { value: async ({ files }: ShareData) => {
      const file = files?.[0];
      document.documentElement.dataset.sharedFile = `${file?.name}:${file?.type}:${file?.size}`;
      throw new DOMException('Share sheet cancelled', 'AbortError');
    } });
  });
  let attempts = 0;
  await page.route(`**${mediaPath}`, route => {
    if (route.request().resourceType() !== 'fetch') return route.fulfill({ status: 204 });
    attempts += 1;
    if (attempts === 1) return route.abort('failed');
    return route.fulfill({ contentType: 'video/mp4', body: 'sample MP4' });
  });
  mockAside.allowConsoleError(/Failed to load resource/);
  await page.goto(`/c/${SESSION_A}`);
  await page.getByRole('link', { name: 'Sample clip' }).click();
  const preview = page.getByRole('dialog', { name: 'Sample clip' });
  await preview.getByRole('button', { name: 'Download MP4' }).click();
  await expect(preview.getByText('Could not download the file. Try again.')).toBeVisible();
  await preview.getByRole('button', { name: 'Download MP4' }).click();
  const save = preview.getByRole('button', { name: 'Save MP4' });
  await save.click();
  await expect(page.locator('html')).toHaveAttribute('data-shared-file', 'Sample clip.mp4:video/mp4:10');
  await expect(save).toBeVisible();
  await expect(preview.getByText('Could not open the save menu. Try again.')).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);
  await preview.getByRole('button', { name: 'Close' }).click();
  await expect(preview).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/c/${SESSION_A}$`));
});

test('overlapping upload batches reserve a shared twelve-file cap', async ({ page }) => {
  let started = 0;
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/upload', async route => {
    started += 1;
    const name = decodeURIComponent(route.request().headers()['x-filename']);
    await pending;
    await route.fulfill({ json: { id: name, name, mime: 'text/plain', bytes: 5, url: '/api/upload/' + name } });
  });
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  const picker = page.locator('input[type=file]').first();
  const selectBatch = (tag: string) => picker.evaluate((input: HTMLInputElement, prefix) => {
    const transfer = new DataTransfer();
    for (let index = 0; index < 8; index += 1) transfer.items.add(new File(['audit'], prefix + index + '.txt', { type: 'text/plain' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, tag);
  try {
    await selectBatch('first');
    await expect.poll(() => started).toBe(1);
    await selectBatch('second');
    await expect.poll(() => started).toBe(2);
    await expect(page.getByRole('button', { name: /^Remove (first|second)/ })).toHaveCount(12);
    await expect(page.getByRole('alert')).toContainText('You can attach up to 12 files.');
  } finally {
    release();
  }
  await expect.poll(() => started).toBe(12);
});
