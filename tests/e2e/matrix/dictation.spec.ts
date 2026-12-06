import type { Locator, Page, Route } from '@playwright/test';
import { expect, SESSION_A, test } from '../fixture';

test.use({ serviceWorkers: 'block', actionTimeout: 6_000 });

type DictationStats = { calls: number; stopped: number };
async function microphone(page: Page, respond: (route: Route) => Promise<void>) {
  await page.addInitScript(() => {
    const fixture: DictationStats = { calls: 0, stopped: 0 };
    Object.assign(window, { auditMicrophone: fixture });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getUserMedia: async () => {
        fixture.calls++;
        const track = new EventTarget();
        Object.assign(track, { stop: () => { fixture.stopped++; } });
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    } });
    class Recorder extends EventTarget {
      state = 'inactive';
      mimeType = 'audio/webm;codecs=opus';
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      onstop: ((event: Event) => void) | null = null;
      static isTypeSupported(type: string) { return type.startsWith('audio/webm'); }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          const frame = new BlobEvent('dataavailable', { data: new Blob(['fixture audio'], { type: this.mimeType }) });
          const end = new Event('stop');
          this.ondataavailable?.(frame);
          this.dispatchEvent(frame);
          this.onstop?.(end);
          this.dispatchEvent(end);
        });
      }
    }
    Object.defineProperty(window, 'MediaRecorder', { configurable: true, value: Recorder });
  });
  await page.route('**/api/transcribe', route =>
    route.request().method() === 'GET' ? route.fulfill({ json: { available: true } }) : respond(route));
}

async function press(button: Locator, isMobile: boolean) {
  if (isMobile) await button.tap();
  else await button.click();
}
const drafts = ['', 'My first note.', 'first line\n\nsecond line', 'Передача готова. 👩🏽‍💻'];
const modes = [
  { name: 'stop into draft', button: 'Stop recording', transcript: 'Cette note est prête.' },
  { name: 'transcribe and send', button: 'Transcribe and send', transcript: 'Cette note est prête.', send: true },
  { name: 'silence with send selected', button: 'Transcribe and send', transcript: '', silence: true },
  { name: 'cancel', button: 'Cancel dictation', transcript: '', cancel: true },
] as const;

for (const [scopeIndex, fresh] of [false, true].entries()) {
  for (const [modeIndex, mode] of modes.entries()) {
    for (const [draftIndex, original] of drafts.entries()) {
      const id = 219 + scopeIndex * modes.length * drafts.length + modeIndex * drafts.length + draftIndex;
      const draftShape = ['empty draft', 'plain draft', 'multiline draft', 'multilingual draft'][draftIndex];
      test(`AUD-A${String(id).padStart(3, '0')} dictation ${mode.name} with ${draftShape} in ${fresh ? 'new' : 'existing'} chat`, async ({ page, isMobile, mockAside }) => {
        mockAside.tabs = [];
        let recordings = 0;
        await microphone(page, route => {
          recordings++;
          expect(route.request().headers()['content-type']).toContain('audio/webm');
          return route.fulfill({ json: { text: mode.transcript } });
        });
        await page.goto('/c/' + SESSION_A);
        if (fresh) await page.locator('#header').getByRole('button', { name: 'New chat', exact: true }).click();
        const draft = page.locator('#draft');
        await draft.fill(original);
        await press(page.getByRole('button', { name: 'Start dictation' }), isMobile);
        await press(page.getByRole('button', { name: mode.button, exact: true }), isMobile);
        const deliveries = () => mockAside.socketMessages.filter(({ op }) => op === 'continue' || op === 'run');
        if ('cancel' in mode) {
          await expect(page.getByRole('button', { name: 'Start dictation' })).toBeVisible();
          await expect(draft).toHaveValue(original);
          expect(recordings).toBe(0);
          expect(deliveries()).toHaveLength(0);
        } else if ('silence' in mode) {
          await expect(page.getByText(/No speech detected/)).toBeVisible();
          await expect(draft).toHaveValue(original);
          expect(recordings).toBe(1);
          expect(deliveries()).toHaveLength(0);
        } else if ('send' in mode) {
          await expect(page.getByText('Streamed assistant reply.')).toBeVisible();
          await expect(draft).toHaveValue('');
          expect(recordings).toBe(1);
          expect(deliveries()).toHaveLength(1);
          expect(deliveries()[0]).toMatchObject({ op: fresh ? 'run' : 'continue',
            prompt: original ? expect.stringMatching(/Cette note est prête\.$/) : mode.transcript });
          if (original) expect(deliveries()[0].prompt).toEqual(expect.stringContaining(original));
        } else {
          await expect(draft).toHaveValue(original ? new RegExp('^' + original.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+Cette note est prête\\.$') : mode.transcript);
          expect(recordings).toBe(1);
          expect(deliveries()).toHaveLength(0);
        }
        await expect.poll(() => page.evaluate(() =>
          (window as unknown as { auditMicrophone: DictationStats }).auditMicrophone)).toEqual({ calls: 1, stopped: 1 });
      });
    }
  }
}
