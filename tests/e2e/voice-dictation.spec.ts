import type { Locator, Page, Route, TestInfo } from '@playwright/test';
import { expect, SESSION_A, test } from './fixture';

declare global {
  interface Window {
    dictationTest: { tracksStopped: number; startup: string[]; allowMic?: () => void };
  }
}

async function installMicrophone(page: Page, holdMic: boolean) {
  await page.addInitScript(holdMic => {
    const state: Window['dictationTest'] = { tracksStopped: 0, startup: [] };
    window.dictationTest = state;
    const track = new EventTarget();
    const stop = () => { state.tracksStopped += 1; };
    const stream = {
      getTracks: () => [Object.assign(track, { stop })],
      getAudioTracks: () => [track],
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => {
        state.startup.push('mic requested');
        if (holdMic) await new Promise<void>(resolve => { state.allowMic = resolve; });
        return stream;
      } },
    });
    if (holdMic) {
      class MeterContext extends AudioContext {
        constructor() {
          super();
          state.startup.push('meter created');
        }
      }
      Object.defineProperty(window, 'AudioContext', { configurable: true, value: MeterContext });
    }

    class Recorder extends EventTarget {
      state = 'inactive';
      mimeType = 'audio/webm;codecs=opus';
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      onstop: ((event: Event) => void) | null = null;
      static isTypeSupported(type: string) { return type.startsWith('audio/webm'); }
      start() { this.state = 'recording'; state.startup.push('recording started'); }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          const data = Object.assign(new Event('dataavailable'), { data: new Blob(['fixture audio'], { type: this.mimeType }) });
          const stopped = new Event('stop');
          this.ondataavailable?.(data as BlobEvent);
          this.dispatchEvent(data);
          this.onstop?.(stopped);
          this.dispatchEvent(stopped);
        });
      }
    }
    Object.defineProperty(window, 'MediaRecorder', { configurable: true, value: Recorder });
  }, holdMic);
}

async function press(button: Locator, testInfo: TestInfo) {
  if (testInfo.project.name === 'mobile-webkit') await button.tap();
  else await button.click();
}

async function prepare(page: Page, transcribe: (route: Route) => Promise<void>, holdMic = false) {
  await installMicrophone(page, holdMic);
  await page.route('**/api/transcribe', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { available: true } });
    return transcribe(route);
  });
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('button', { name: 'Start dictation' })).toBeVisible();
}

function deliveries(messages: Record<string, unknown>[]) {
  return messages.filter(message => message.op === 'run' || message.op === 'continue');
}

test('records before starting the waveform and releases a canceled microphone request', async ({ page, mockAside }, testInfo) => {
  await prepare(page, route => route.fulfill({ json: { text: 'The transcript is ready.' } }), true);
  const mic = page.getByRole('button', { name: 'Start dictation' });
  const stop = page.getByRole('button', { name: 'Stop recording' });
  const cancel = page.getByRole('button', { name: 'Cancel dictation' });
  await press(mic, testInfo);
  await expect(cancel).toBeVisible();
  await expect(stop).toBeHidden();
  expect(await page.evaluate(() => window.dictationTest.startup)).toEqual(['mic requested']);

  await press(cancel, testInfo);
  await page.evaluate(() => window.dictationTest.allowMic?.());
  await expect(mic).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.dictationTest.tracksStopped)).toBe(1);

  await press(mic, testInfo);
  await expect(cancel).toBeVisible();
  await page.evaluate(() => window.dictationTest.allowMic?.());
  await expect(stop).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.dictationTest.startup)).toEqual([
    'mic requested', 'mic requested', 'recording started', 'meter created',
  ]);
  await press(stop, testInfo);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('The transcript is ready.');
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});

test('an empty mobile composer stays anchored throughout dictation', async ({ page, isMobile }, testInfo) => {
  test.skip(!isMobile, 'Checks the touch composer layout.');
  await page.setViewportSize({ width: 402, height: 874 });
  let finish = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await prepare(page, async route => {
    await pending;
    await route.fulfill({ json: { text: 'A short dictated draft.' } });
  }, true);
  const mic = page.getByRole('button', { name: 'Start dictation' });
  const stop = page.getByRole('button', { name: 'Stop recording' });
  const composer = page.locator('#composer form');
  const draft = page.getByRole('textbox', { name: 'Message' });
  const initial = await composer.boundingBox();
  if (!initial) throw new Error('The composer must be visible before starting dictation.');
  const expectAnchored = async () => {
    const current = await composer.boundingBox();
    if (!current) throw new Error('The composer must remain visible throughout dictation.');
    expect(Math.abs(current.y - initial.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(current.height - initial.height)).toBeLessThanOrEqual(1);
  };
  try {
    await press(mic, testInfo);
    await expect(page.getByRole('button', { name: 'Cancel dictation' })).toBeVisible();
    await expectAnchored();
    await page.evaluate(() => window.dictationTest.allowMic?.());
    await expect(stop).toBeVisible();
    await expectAnchored();
    await press(stop, testInfo);
    await expect(page.getByText('Transcribing…')).toBeVisible();
    await expectAnchored();
    await expect(draft).toBeHidden();
  } finally {
    finish();
  }
  await expect(draft).toHaveValue('A short dictated draft.');
  await expect(draft).not.toBeFocused();
  await expectAnchored();
});

test('square stops the microphone and inserts the transcript into an editable draft', async ({ page, mockAside }, testInfo) => {
  let recordings = 0;
  await prepare(page, async route => {
    recordings += 1;
    expect(route.request().headers().authorization).toBe('Bearer e2e-token');
    expect(route.request().headers()['content-type']).toContain('audio/webm');
    // WebKit's intercepted request omits binary fetch bodies.
    if (testInfo.project.name !== 'mobile-webkit') expect(route.request().postData()).toBe('fixture audio');
    await route.fulfill({ json: { text: 'The transcript is ready.' } });
  });
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('My existing draft.');
  await press(page.getByRole('button', { name: 'Start dictation' }), testInfo);
  await press(page.getByRole('button', { name: 'Stop recording' }), testInfo);
  await expect(draft).toHaveValue(/^My existing draft\.\s+The transcript is ready\.$/);
  await expect.poll(() => page.evaluate(() => window.dictationTest.tracksStopped)).toBe(1);
  expect(recordings).toBe(1);
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});

test('a ten-minute recording stops into the draft and releases the screen wake lock', async ({ page, mockAside }, testInfo) => {
  await page.clock.install();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: async () => {
        document.documentElement.dataset.wakeLock = 'held';
        return { release: async () => { document.documentElement.dataset.wakeLock = 'released'; } };
      } },
    });
  });
  await prepare(page, route => route.fulfill({ json: { text: 'Long transcript.' } }));
  await press(page.getByRole('button', { name: 'Start dictation' }), testInfo);
  await expect(page.locator('html')).toHaveAttribute('data-wake-lock', 'held');
  await page.clock.fastForward(598_000);
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
  await page.clock.fastForward(2_000);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Long transcript.');
  await expect(page.locator('html')).toHaveAttribute('data-wake-lock', 'released');
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});

test('arrow waits for transcription, then sends exactly once', async ({ page, mockAside }, testInfo) => {
  let finish = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let recordings = 0;
  await prepare(page, async route => {
    recordings += 1;
    await pending;
    await route.fulfill({ json: { text: 'A dictated message.' } });
  });
  try {
    await press(page.getByRole('button', { name: 'Start dictation' }), testInfo);
    await press(page.getByRole('button', { name: 'Transcribe and send' }), testInfo);
    await expect.poll(() => recordings).toBe(1);
    await expect.poll(() => page.evaluate(() => window.dictationTest.tracksStopped)).toBe(1);
    expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
  } finally {
    finish();
  }
  await expect(page.getByRole('article', { name: 'Your message' }).last()).toContainText('A dictated message.');
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');
  expect(deliveries(mockAside.socketMessages)).toHaveLength(1);
});

test('native haptic taps start and stop dictation once', async ({ page, isMobile, mockAside }) => {
  test.skip(!isMobile, 'Haptics use the native iPhone switch.');
  await page.addInitScript(() => localStorage.setItem('asideRelaySendHaptics', 'on'));
  let recordings = 0;
  await prepare(page, async route => {
    recordings += 1;
    await route.fulfill({ json: { text: 'Voice with haptics.' } });
  });
  for (const name of ['Start dictation', 'Stop recording']) {
    await page.getByRole('button', { name, exact: true })
      .locator('xpath=following-sibling::input[@data-haptic-target]').tap();
  }
  const draft = page.getByRole('textbox', { name: 'Message' });
  await expect(draft).toHaveValue('Voice with haptics.');
  await expect(draft).not.toBeFocused();
  expect(recordings).toBe(1);
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});

test('an edit made while transcribing is kept for review', async ({ page, mockAside }, testInfo) => {
  let finish = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await prepare(page, async route => {
    await pending;
    await route.fulfill({ json: { text: 'Keep these spoken words.' } });
  });
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Before recording.');
  try {
    await press(page.getByRole('button', { name: 'Start dictation' }), testInfo);
    await press(page.getByRole('button', { name: 'Transcribe and send' }), testInfo);
    await expect(page.getByText('Transcribing…')).toBeVisible();
    await draft.fill('Updated while waiting.');
  } finally {
    finish();
  }
  await expect(draft).toHaveValue(/^Updated while waiting\.\s+Keep these spoken words\.$/);
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});

test('arrow queues a dictated follow-up that can be steered in one tap', async ({ page, mockAside }, testInfo) => {
  mockAside.running.add(SESSION_A);
  mockAside.sessions[0].status = 'running';
  await prepare(page, route => route.fulfill({ json: { text: 'A spoken follow-up.' } }));
  await press(page.getByRole('button', { name: 'Start dictation' }), testInfo);
  await press(page.getByRole('button', { name: 'Transcribe and queue' }), testInfo);
  const queued = page.getByRole('article', { name: 'Queued message 1' });
  await expect(queued).toContainText('A spoken follow-up.');
  const path = `/api/sessions/${SESSION_A}/followups`;
  const posts = mockAside.calls.filter(call => call.method === 'POST' && call.path === path);
  expect(posts).toHaveLength(1);
  expect(posts[0].body).toMatchObject({ prompt: 'A spoken follow-up.', delivery: 'queue' });
  await press(queued.getByRole('button', { name: 'Steer now', exact: true }), testInfo);
  await expect(queued).toHaveCount(0);
  expect(mockAside.calls.filter(call => call.method === 'POST' && call.path.startsWith(`${path}/`) && call.path.endsWith('/steer'))).toHaveLength(1);
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});

test('cancel discards the recording and keeps the original draft', async ({ page, mockAside }, testInfo) => {
  let recordings = 0;
  await prepare(page, async route => { recordings += 1; await route.fulfill({ json: { text: '' } }); });
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Keep this.');
  await press(page.getByRole('button', { name: 'Start dictation' }), testInfo);
  await press(page.getByRole('button', { name: 'Cancel dictation' }), testInfo);
  await expect(draft).toHaveValue('Keep this.');
  await expect.poll(() => page.evaluate(() => window.dictationTest.tracksStopped)).toBe(1);
  expect(recordings).toBe(0);
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});

test('silence and transcription errors never send the existing draft', async ({ page, mockAside }, testInfo) => {
  let attempt = 0;
  await prepare(page, route => ++attempt === 1
    ? route.fulfill({ json: { text: '' } })
    : route.fulfill({ status: 503, json: { detail: 'Whisper is unavailable.' } }));
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Still waiting for my voice note.');
  mockAside.allowConsoleError(/status of 503|load resource/);
  for (const error of [/No speech detected/, /Whisper is unavailable on the Mac/]) {
    await press(page.getByRole('button', { name: 'Start dictation' }), testInfo);
    await press(page.getByRole('button', { name: 'Transcribe and send' }), testInfo);
    await expect(page.getByText(error)).toBeVisible();
    await expect(draft).toHaveValue('Still waiting for my voice note.');
  }
  expect(deliveries(mockAside.socketMessages)).toHaveLength(0);
});
