import { devices } from '@playwright/test';
import { expect, SESSION_A, test } from './fixture';

const { viewport, userAgent, deviceScaleFactor } = devices['iPhone 13'];
// Playwright's WebKit wheel requires isMobile:false. Keep the phone viewport and UA.
test.use({ viewport, userAgent, deviceScaleFactor, hasTouch: true, isMobile: false });

test('mixed-height messages stay steady during older and newer gestures', async ({ page, context, browserName, mockAside }) => {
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
  for (const direction of [...Array<number>(12).fill(1), ...Array<number>(4).fill(-1)]) {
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
        type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: Math.round(box.y + box.height * (.5 + direction * (step / 8 - .5) * .78)) }],
      });
      await touch('touchStart', 0);
      for (let step = 1; step <= 8; step++) await touch('touchMove', step);
      await touch('touchEnd', 8);
    } else {
      for (let step = 0; step < 10; step++) await page.mouse.wheel(0, direction * -68);
    }
    shifts.push(await frames);
  }

  const worstBackward = Math.max(...shifts.map(shift => shift.backward));
  const worstForward = Math.max(...shifts.map(shift => shift.forward));
  console.info(`Gesture displacement (${browserName}): ${worstBackward}px backward, ${worstForward}px forward per frame`);
  const renderedList = scroller.locator('[data-viewport-type] [data-testid="virtuoso-item-list"]');
  await expect.poll(() => renderedList.evaluate(element => getComputedStyle(element).translate)).toBe('none');
  expect(mockAside.calls.filter(call => call.path.includes('/messages?') && call.path.includes('before='))).toHaveLength(0);
  expect(Math.min(...shifts.map(shift => shift.travel)), 'each gesture moved in the requested direction').toBeGreaterThan(100);
  expect(worstBackward, JSON.stringify(shifts)).toBeLessThan(120);
  expect(worstForward, JSON.stringify(shifts)).toBeLessThan(240);
});
