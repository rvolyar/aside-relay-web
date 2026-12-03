import { devices } from '@playwright/test';
import { expect, SESSION_A, test } from './fixture';

const { viewport, userAgent, deviceScaleFactor } = devices['iPhone 13'];
// Playwright's WebKit wheel requires isMobile:false. Keep the phone viewport and UA.
test.use({ viewport, userAgent, deviceScaleFactor, hasTouch: true, isMobile: false });

test('mixed-height messages stay steady while reading and composing', async ({ page, context, browserName, mockAside }) => {
  test.setTimeout(45_000);
  mockAside.tabs = [];
  const tallTable = '\n\n| Item | Details |\n|---|---|\n' + Array.from({ length: 5 }, (_, index) =>
    `| Entry ${index} | ${'Mixed-length notes and an [example](https://example.org). '.repeat(3)} |`).join('\n');
  mockAside.messages.set(SESSION_A, Array.from({ length: 400 }, (_, seq) => ({
    seq, role: seq % 2 ? 'assistant' : 'user', ts: 1780000000000 + seq,
    blocks: [{ type: 'text', text: `Gesture turn ${seq}`
      + (seq % 7 === 0 ? '\n\n' + 'The transcript includes longer messages and variable row heights. '.repeat(18) : '')
      + (seq % 13 === 0 ? '\n\n```js\nconst entries = sample.map(item => item.value);\n```' : '')
      + (seq === 369 || seq === 387 ? tallTable : '') }],
  })));
  await page.goto(`/c/${SESSION_A}`);
  const scroller = page.locator('#chatScroll');
  await expect(scroller.getByText('Gesture turn 399', { exact: true })).toBeVisible();
  await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2);
  const box = await scroller.boundingBox();
  if (!box) throw new Error('Conversation scroller is missing.');
  const x = Math.round(box.x + box.width / 2);
  await page.mouse.move(x, Math.round(box.y + box.height / 2));
  const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : undefined;
  if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  const shifts: { backward: number; forward: number; travel: number }[] = [];
  const draft = page.getByRole('textbox', { name: 'Message' });
  const pendingDraft = 'An unsent draft during the scroll gesture';
  const directions = [...Array<number>(12).fill(1), ...Array<number>(8).fill(-1)];
  let gestureBox = box;
  for (const [index, direction] of directions.entries()) {
    if (index === 16) {
      await scroller.evaluate(el => {
        const latest = el.scrollHeight - el.clientHeight;
        if (latest - el.scrollTop < 5000) el.scrollTo({ top: Math.max(0, latest - 5000), behavior: 'instant' });
      });
      await draft.tap();
      await draft.fill(pendingDraft);
      await expect(draft).toBeFocused();
      const focusedBox = await scroller.boundingBox();
      if (!focusedBox) throw new Error('Conversation scroller is missing while the draft is focused.');
      gestureBox = focusedBox;
    }
    let gestureX = x;
    let startY = gestureBox.y + gestureBox.height * (.5 - direction * .39);
    const endY = gestureBox.y + gestureBox.height * (.5 + direction * .39);
    if (index >= 16) {
      // A drag across the floating arrow must still scroll the transcript when the draft is focused.
      const jump = page.getByRole('button', { name: 'Scroll to latest message' });
      await expect(jump).toBeVisible();
      const jumpBox = await jump.boundingBox();
      if (!jumpBox) throw new Error('Jump to latest button is missing.');
      gestureX = Math.round(jumpBox.x + jumpBox.width / 2);
      startY = jumpBox.y + jumpBox.height / 2;
      await page.mouse.move(gestureX, Math.round(startY));
    }
    const frames = scroller.evaluate((el, direction) => new Promise<{ backward: number; forward: number; travel: number }>(resolve => {
      let previous = new Map<string, number>();
      let backward = 0;
      let forward = 0;
      let travel = 0;
      const start = performance.now();
      function read(time: number) {
        const top = el.getBoundingClientRect().top;
        const rows = new Map([...el.querySelectorAll<HTMLElement>('article[data-message-id]')].map(row =>
          [row.dataset.messageId!, row.getBoundingClientRect().top - top]));
        for (const [id, position] of rows) {
          const prior = previous.get(id);
          if (prior === undefined) continue;
          const change = (position - prior) * direction;
          backward = Math.max(backward, -change);
          forward = Math.max(forward, change);
          travel += change;
          break;
        }
        previous = rows;
        if (time - start < 780) requestAnimationFrame(read);
        else resolve({ backward: Math.round(backward), forward: Math.round(forward), travel: Math.round(travel) });
      }
      requestAnimationFrame(read);
    }), direction);

    if (cdp) {
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', step: number) => cdp.send('Input.dispatchTouchEvent', {
        type, touchPoints: type === 'touchEnd' ? [] : [{ x: gestureX, y: Math.round(startY + (endY - startY) * step / 8) }],
      });
      await touch('touchStart', 0);
      for (let step = 1; step <= 8; step++) await touch('touchMove', step);
      await touch('touchEnd', 8);
    } else {
      for (let step = 0; step < 10; step++) await page.mouse.wheel(0, direction * -68);
    }
    shifts.push(await frames);
  }

  await expect(draft).toHaveValue(pendingDraft);
  expect(mockAside.socketMessages.filter(message => message.op === 'run' || message.op === 'continue')).toHaveLength(0);

  const worstBackward = Math.max(...shifts.map(shift => shift.backward));
  const worstForward = Math.max(...shifts.map(shift => shift.forward));
  console.info(`Gesture displacement (${browserName}): ${worstBackward}px backward, ${worstForward}px forward per frame`);
  const renderedList = scroller.locator('[data-viewport-type] [data-testid="virtuoso-item-list"]');
  await expect.poll(() => renderedList.evaluate(element => getComputedStyle(element).translate)).toBe('none');
  expect(mockAside.calls.filter(call => call.path.includes('/messages?') && call.path.includes('before='))).toHaveLength(0);
  expect(Math.min(...shifts.map(shift => shift.travel)), `each gesture moved in the requested direction: ${JSON.stringify(shifts)}`).toBeGreaterThan(100);
  expect(worstBackward, JSON.stringify(shifts)).toBeLessThan(120);
  expect(worstForward, JSON.stringify(shifts)).toBeLessThan(240);

  await draft.focus();
  await page.getByRole('button', { name: 'Scroll to latest message' }).click();
  await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(3);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue(pendingDraft);
});
