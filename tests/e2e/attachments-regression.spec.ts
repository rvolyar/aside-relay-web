import { test, expect, SESSION_A } from './fixture';

const RELATIVE_IMAGE_PATH = 'tmp/image.webp';
const IMAGE_API_PATH = `/api/sessions/${SESSION_A}/file/${RELATIVE_IMAGE_PATH}`;
const IMAGE_BODY = '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"><rect width="3" height="2" fill="red"/></svg>';

for (const haptics of [false, true]) {
  test(`iPhone + opens the native file chooser with haptics ${haptics ? 'on' : 'off'}`, async ({ page, isMobile, mockAside }) => {
    test.skip(!isMobile, 'iPhone attachment flow');
    await page.addInitScript(enabled => localStorage.setItem('asideRelaySendHaptics', enabled ? 'on' : 'off'), haptics);
    const photo = 'portrait-stripes.heic';
    const document = 'README.md';
    const uploads: string[] = [];
    const previewUrl = '/api/upload/native-picker-photo.jpg';
    await page.route('**/api/upload', route => {
      const name = decodeURIComponent(route.request().headers()['x-filename']);
      uploads.push(name);
      return route.fulfill({ json: name === photo
        ? { id: 'picker-photo', name: 'portrait-stripes.jpg', mime: 'image/jpeg', bytes: 8, url: previewUrl }
        : { id: 'picker-document', name, mime: 'text/markdown', bytes: 8, url: '/api/upload/picker-document' } });
    });
    await page.route(`**${previewUrl}`, route => route.fulfill({ contentType: 'image/svg+xml', body: IMAGE_BODY }));

    await page.goto(`/c/${SESSION_A}`);
    if (!haptics) await page.locator('#header').getByRole('button', { name: 'New chat', exact: true }).tap();
    const draft = page.getByRole('textbox', { name: 'Message' });
    await draft.fill('Keep this draft');
    const plus = page.getByRole('button', { name: 'Attach photos or files' });
    const target = haptics ? plus.locator('xpath=following-sibling::input[@data-haptic-target]') : plus;
    let pickerCount = 0;
    page.on('filechooser', () => ++pickerCount);
    async function openPicker() {
      const [picker] = await Promise.all([page.waitForEvent('filechooser'), target.tap()]);
      await expect(page.getByRole('dialog', { name: 'Add to message' })).toHaveCount(0);
      expect(picker.isMultiple()).toBe(true);
      return picker;
    }

    const canceled = await openPicker();
    await canceled.setFiles([]);
    await expect(draft).toHaveValue('Keep this draft');
    expect(uploads).toEqual([]);

    const picker = await openPicker();
    await picker.setFiles([`tests/fixtures/${photo}`, document]);
    await expect(page.getByRole('img', { name: 'portrait-stripes.jpg' })).toHaveAttribute('src', previewUrl);
    await expect(page.getByRole('button', { name: 'Remove ' + document })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
    await expect(draft).toHaveValue('Keep this draft');
    expect(uploads).toEqual([photo, document]);
    expect(pickerCount).toBe(2);
    expect(mockAside.socketMessages.filter(message => message.op === 'run' || message.op === 'continue')).toEqual([]);
  });
}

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

for (const source of ['file and item lists', 'item list only']) {
  test(`paste deduplicates image copies from the ${source}`, async ({ page }) => {
    const uploaded: string[] = [];
    await page.route('**/api/upload', route => {
      const name = decodeURIComponent(route.request().headers()['x-filename']);
      const id = `pasted-image-${uploaded.push(name)}`;
      return route.fulfill({ json: { id, name, mime: 'image/gif', bytes: 42, url: '/api/upload/' + id } });
    });
    await page.goto(`/c/${SESSION_A}`);
    const draft = page.getByRole('textbox', { name: 'Message' });
    await draft.fill('Keep this text.');
    const paste = () => draft.evaluate((element, itemsOnly) => {
      const pixels = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), char => char.charCodeAt(0));
      const other = pixels.slice();
      other[13] = 255;
      const original = new File([pixels], 'clipboard.gif', { type: 'image/gif', lastModified: 0 });
      const mirrored = new File([pixels], 'clipboard.gif', { type: 'image/gif', lastModified: 1 });
      const distinct = new File([other], 'another.gif', { type: 'image/gif', lastModified: 0 });
      const clipboard = new DataTransfer();
      if (itemsOnly) clipboard.items.add(original);
      clipboard.items.add(mirrored);
      clipboard.items.add(distinct);
      Object.defineProperty(clipboard, 'files', { value: itemsOnly ? [] : [original, distinct] });
      return !element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
    }, source === 'item list only');
    const original = page.getByRole('button', { name: 'Remove clipboard.gif', exact: true });
    const distinct = page.getByRole('button', { name: 'Remove another.gif', exact: true });
    expect(await paste()).toBe(true);
    await expect(original).toHaveCount(1);
    await expect(distinct).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
    expect(uploaded).toEqual(['clipboard.gif', 'another.gif']);
    expect(await paste()).toBe(true);
    await expect(original).toHaveCount(2);
    await expect(distinct).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
    expect(uploaded).toEqual(['clipboard.gif', 'another.gif', 'clipboard.gif', 'another.gif']);
    await expect(draft).toHaveValue('Keep this text.');
  });
}

test('PDF, Word, audio, and movie clipboard files join one draft once and can be sent', async ({ page, mockAside, isMobile }) => {
  const documents = [
    { name: 'Meeting notes.pdf', type: 'application/pdf', contents: '%PDF-1.7 PDF example' },
    { name: 'Budget draft.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', contents: 'Word example' },
  ];
  const media = [
    { name: 'Interview.mp3', type: '', contents: 'MP3 example with no advertised MIME type' },
    { name: 'Walkthrough.mov', type: 'video/quicktime', contents: 'QuickTime example' },
  ];
  const files = [...documents, ...media];
  const uploaded: { name: string; id: string }[] = [];
  await page.route('**/api/upload', async route => {
    const name = decodeURIComponent(route.request().headers()['x-filename']);
    const fixture = files.find(file => file.name === name);
    if (!fixture) throw new Error('An unexpected clipboard file was uploaded.');
    // WebKit does not expose the intercepted binary request body to Playwright.
    if (!isMobile) expect(route.request().postData()).toBe(fixture.contents);
    const id = 'paste-' + name.split('.').at(-1);
    uploaded.push({ id, name });
    await route.fulfill({ json: { id, name, mime: fixture.type || 'audio/mpeg', bytes: fixture.contents.length, url: '/api/upload/' + id } });
  });

  await page.goto(`/c/${SESSION_A}`);
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Please summarize the attachments.');
  for (const { batch, itemsOnly } of [{ batch: documents, itemsOnly: false }, { batch: media, itemsOnly: true }]) {
    const wasHandled = await draft.evaluate((element, { batch, itemsOnly }) => {
      const data = new DataTransfer();
      for (const file of batch) data.items.add(new File([file.contents], file.name, { type: file.type, lastModified: 0 }));
      if (itemsOnly) Object.defineProperty(data, 'files', { value: [] });
      return !element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, { batch, itemsOnly });
    expect(wasHandled).toBe(true);
  }

  for (const file of files) await expect(page.getByRole('button', { name: 'Remove ' + file.name, exact: true })).toBeVisible();
  await expect(draft).toHaveValue('Please summarize the attachments.');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  expect(uploaded.map(file => file.name).sort()).toEqual(files.map(file => file.name).sort());
  expect(mockAside.socketMessages.filter(message => message.op === 'continue')).toHaveLength(0);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Streamed assistant reply.')).toBeVisible();
  expect(mockAside.socketMessages.filter(message => message.op === 'continue')).toMatchObject([
    { prompt: 'Please summarize the attachments.', attachments: expect.arrayContaining(uploaded) },
  ]);
});

test('local clipboard references offer the Files picker and ordinary text and links keep pasting', async ({ page, mockAside, isMobile }) => {
  await page.goto(`/c/${SESSION_A}`);
  const draft = page.getByRole('textbox', { name: 'Message' });
  for (const value of ['A paragraph', 'https://example.com/report.pdf']) {
    const wasHandled = await draft.evaluate((element, value) => {
      const data = new DataTransfer();
      data.setData('text/plain', value);
      return !element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, value);
    expect(wasHandled).toBe(false);
  }
  const wasHandled = await draft.evaluate(element => {
    const data = new DataTransfer();
    data.setData('text/uri-list', 'file:///private/example.pdf');
    return !element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  expect(wasHandled).toBe(true);
  await expect(page.getByText(isMobile ? 'The copied file is unavailable. Tap + to attach it.' : 'The copied file is unavailable. Use + → Upload files to attach it.')).toBeVisible();
  await expect(draft).toHaveValue('');
  expect(mockAside.calls.filter(call => call.path === '/api/upload')).toHaveLength(0);
  const picker = page.locator('input[type="file"]').first();
  for (const extension of ['pdf', 'docx', 'mp3', 'm4a', 'wav', 'mp4', 'mov']) {
    const accept = (await picker.getAttribute('accept'))?.split(',');
    expect(accept).toContain('.' + extension);
  }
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

test('PDF links open the current conversation file through its authenticated route', async ({ page, mockAside }) => {
  const artifactPath = `/api/native/files/sessions/${SESSION_A}/artifacts/artifacts/Guide%20UA.pdf`;
  const temporaryPath = `/api/sessions/${SESSION_A}/file/tmp/Notes.pdf`;
  mockAside.messages.get(SESSION_A)?.push({
    seq: 2, role: 'assistant', ts: Date.now(),
    blocks: [{ type: 'text', text: '[Download the Ukrainian guide](artifacts/Guide%20UA.pdf) · [Notes](./tmp/Notes.pdf#page=2) · [External PDF](https://example.com/sample.pdf)' }],
  });
  let downloads = 0;
  await page.context().route(`**${artifactPath}`, route => {
    downloads += 1;
    return route.fulfill({
      contentType: 'application/pdf',
      headers: { 'Content-Disposition': 'attachment; filename="Guide UA.pdf"' },
      body: '%PDF-1.4 sample',
    });
  });
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('link', { name: 'Notes' })).toHaveAttribute('href', temporaryPath + '#page=2');
  await expect(page.getByRole('link', { name: 'External PDF' })).toHaveAttribute('href', 'https://example.com/sample.pdf');
  const guide = page.getByRole('link', { name: 'Download the Ukrainian guide' });
  await expect(guide).toHaveAttribute('href', artifactPath);
  await guide.click();
  await expect.poll(() => downloads).toBe(1);
  await expect(page).toHaveURL(`/c/${SESSION_A}`);
});

test('the iPhone Home Screen app opens every PDF page, saves the original, and returns to the chat', async ({ page, mockAside, isMobile }) => {
  test.skip(!isMobile, 'iPhone Home Screen sharing');
  const artifactPath = `/api/native/files/sessions/${SESSION_A}/artifacts/artifacts/Guide%20UA.pdf`;
  mockAside.messages.get(SESSION_A)?.push({
    seq: 2, role: 'assistant', ts: Date.now(),
    blocks: [{ type: 'text', text: '[Download the Ukrainian guide](artifacts/Guide%20UA.pdf#page=2)' }],
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    Object.defineProperty(navigator, 'share', { value: async ({ files }: ShareData) => {
      const file = files?.[0];
      if (!file) return;
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      document.documentElement.dataset.sharedFile = `${file.name}:${file.type}:${digest}`;
    } });
    Object.defineProperty(navigator, 'canShare', { value: () => true });
  });
  let attempts = 0;
  await page.route(`**${artifactPath}`, route => {
    if (++attempts === 1) return route.fulfill({ json: { detail: 'not found' } });
    return route.fulfill({
      path: 'tests/fixtures/preview-two-pages.pdf',
      contentType: 'application/pdf',
      headers: { 'Content-Disposition': 'attachment; filename="Guide UA.pdf"' },
    });
  });
  await page.goto(`/c/${SESSION_A}`);
  await page.getByRole('link', { name: 'Download the Ukrainian guide' }).tap();
  const pdf = page.getByRole('dialog', { name: 'Download the Ukrainian guide' });
  await expect(pdf.getByText('Could not open this PDF.')).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-shared-file', /.+/);
  await pdf.getByRole('button', { name: 'Try again' }).tap();
  const checkPage = async (number: number, rgba: number[]) => {
    await expect(pdf.getByText(`Page ${number} of 2`)).toBeVisible();
    const canvas = pdf.getByRole('img', { name: `PDF page ${number}` });
    await expect(canvas).toBeVisible();
    expect(await canvas.evaluate((element: HTMLCanvasElement) =>
      Array.from(element.getContext('2d')!.getImageData(20, 20, 1, 1).data))).toEqual(rgba);
  };
  await checkPage(2, [0, 0, 255, 255]);
  await pdf.getByRole('button', { name: 'Previous page' }).tap();
  await checkPage(1, [255, 0, 0, 255]);
  const firstPage = pdf.getByRole('img', { name: 'PDF page 1' });
  const widthBeforeZoom = (await firstPage.boundingBox())!.width;
  await pdf.getByRole('button', { name: 'Zoom in' }).tap();
  await expect.poll(async () => (await firstPage.boundingBox())!.width).toBeGreaterThan(widthBeforeZoom);
  await pdf.getByRole('button', { name: 'Save PDF' }).tap();
  await expect(page.locator('html')).toHaveAttribute('data-shared-file', 'Guide UA.pdf:application/pdf:745f69876d59815cedc9da6dd68eed0a787655266855e3e36785d1f6990d4c11');
  expect(attempts).toBe(2);
  expect(page.context().pages()).toHaveLength(1);
  await pdf.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(pdf).toBeHidden();
  await expect(page).toHaveURL(`/c/${SESSION_A}`);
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
