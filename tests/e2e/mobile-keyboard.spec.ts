import type { Page } from '@playwright/test';
import { expect, SESSION_A, test } from './fixture';

type ViewportValues = {
  width: number;
  height: number;
  offsetTop: number;
  innerHeight?: number;
  layoutHeight?: number;
};

type MockViewport = {
  set: (values: ViewportValues, event?: 'resize' | 'scroll' | false) => void;
  setVisibility: (state: DocumentVisibilityState) => void;
  snapshot: () => ViewportValues;
};

declare global {
  interface Window {
    __mockViewport: MockViewport;
  }
}

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-webkit', 'iPhone visual viewport regression');
  await page.addInitScript(() => {
    const nativeInnerHeight = window.innerHeight;
    const values: ViewportValues = {
      width: window.innerWidth,
      height: nativeInnerHeight,
      offsetTop: 0,
      innerHeight: nativeInnerHeight,
      layoutHeight: nativeInnerHeight,
    };
    let visibilityState: DocumentVisibilityState = 'visible';
    const viewport = new EventTarget() as EventTarget & VisualViewport;
    Object.defineProperties(viewport, {
      width: { get: () => values.width },
      height: { get: () => values.height },
      offsetTop: { get: () => values.offsetTop },
      offsetLeft: { get: () => 0 },
      pageTop: { get: () => values.offsetTop },
      pageLeft: { get: () => 0 },
      scale: { get: () => 1 },
    });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => values.innerHeight });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibilityState });
    let hasLayoutHeightOverride = false;
    window.__mockViewport = {
      set(next, event = 'resize') {
        Object.assign(values, next);
        if (!hasLayoutHeightOverride) {
          Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => values.layoutHeight });
          hasLayoutHeightOverride = true;
        }
        if (event) viewport.dispatchEvent(new Event(event));
      },
      setVisibility(next) { visibilityState = next; },
      snapshot() { return { ...values }; },
    };
  });
});

async function openChat(page: Page) {
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
}

test('keyboard panning keeps the fixed header and composer inside the visible viewport', async ({ page }) => {
  await openChat(page);
  const screen = requiredViewport(page);
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Draft survives keyboard geometry changes');

  const keyboard = {
    width: screen.width,
    height: screen.height - 280,
    offsetTop: 48,
    innerHeight: screen.height,
    layoutHeight: screen.height,
  };
  await setViewport(page, keyboard);
  await expectKeyboardLayout(page, keyboard.offsetTop, keyboard.offsetTop + keyboard.height);
  await expect(page.getByRole('button', { name: 'Open browser', exact: true })).toBeVisible();

  await setViewport(page, { ...keyboard, innerHeight: keyboard.height, layoutHeight: keyboard.height });
  await expectKeyboardLayout(page, keyboard.offsetTop, keyboard.offsetTop + keyboard.height);
  await expect(page.getByRole('button', { name: 'Open browser', exact: true })).toHaveCount(1);
  await expect(draft).toHaveValue('Draft survives keyboard geometry changes');
});

test('stale visual viewport values cannot displace the shell after a portrait landscape round trip', async ({ page }) => {
  await openChat(page);
  const portrait = requiredViewport(page);
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Rotation draft');
  await draft.blur();

  const landscape = { width: portrait.height, height: portrait.width };
  await page.setViewportSize(landscape);
  await setViewport(page, { ...landscape, offsetTop: 0, innerHeight: landscape.height, layoutHeight: landscape.height });
  await page.setViewportSize(portrait);
  await setViewport(page, {
    width: portrait.width,
    height: portrait.height - 230,
    offsetTop: 96,
    innerHeight: portrait.height,
    layoutHeight: portrait.height,
  });

  await expect.poll(() => shellBounds(page)).toMatchObject({ top: 0, height: portrait.height });
  await expect.poll(() => composerBottom(page)).toBeCloseTo(portrait.height, 0);
  await expect(headerTop(page)).resolves.toBeGreaterThanOrEqual(0);
  await expect(draft).toHaveValue('Rotation draft');
});

test('a viewport correction that settles after 100ms is reconciled without another viewport event', async ({ page }) => {
  await openChat(page);
  const screen = requiredViewport(page);
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Late viewport draft');
  await setViewport(page, {
    width: screen.width,
    height: screen.height - 190,
    offsetTop: 20,
    innerHeight: screen.height,
    layoutHeight: screen.height,
  });

  const settled = {
    width: screen.width,
    height: screen.height - 300,
    offsetTop: 64,
    innerHeight: screen.height,
    layoutHeight: screen.height,
  };
  await page.waitForTimeout(160);
  await setViewport(page, settled, false);

  await expect.poll(() => composerBottom(page), { timeout: 2_000 }).toBeCloseTo(settled.offsetTop + settled.height, 0);
  await expect(page.getByRole('button', { name: 'Open browser', exact: true })).toHaveCount(1);
  await expect(draft).toHaveValue('Late viewport draft');
});

test('app return signals recover stale geometry across repeated keyboard and rotation cycles', async ({ page, mockAside }) => {
  await openChat(page);
  const portrait = requiredViewport(page);
  const landscape = { width: portrait.height, height: portrait.width };
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Persistent draft');

  for (let cycle = 0; cycle < 4; cycle += 1) {
    const keyboard = {
      width: portrait.width,
      height: portrait.height - 260 - cycle * 4,
      offsetTop: 32 + cycle,
      innerHeight: portrait.height,
      layoutHeight: portrait.height,
    };
    await setViewport(page, keyboard);
    await expectKeyboardLayout(page, keyboard.offsetTop, keyboard.offsetTop + keyboard.height);
    await expect(page.getByRole('button', { name: 'Open browser', exact: true })).toBeVisible();

    await page.setViewportSize(landscape);
    const rotatedKeyboard = {
      width: landscape.width,
      height: landscape.height - 180,
      offsetTop: 24,
      innerHeight: landscape.height,
      layoutHeight: landscape.height,
    };
    await setViewport(page, rotatedKeyboard);
    await expectKeyboardLayout(page, rotatedKeyboard.offsetTop, rotatedKeyboard.offsetTop + rotatedKeyboard.height);
    await page.setViewportSize(portrait);

    await page.evaluate(values => {
      const mock = window.__mockViewport;
      mock.set(values, false);
      mock.setVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      mock.setVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      window.dispatchEvent(new Event('focus'));
    }, { width: portrait.width, height: portrait.height, offsetTop: 0, innerHeight: portrait.height, layoutHeight: portrait.height });

    await expect.poll(() => composerBottom(page)).toBeCloseTo(portrait.height, 0);
    await expect.poll(() => shellBounds(page)).toMatchObject({ top: 0, height: portrait.height });
    const toolbarButton = page.locator('#composer button[aria-label="Open browser"]');
    await expect(toolbarButton).toHaveCount(1);
    await expect(toolbarButton).toBeHidden();
    await expect(draft).toHaveValue('Persistent draft');
  }
  expect(mockAside.socketMessages.filter(message => message.op === 'run' || message.op === 'continue')).toEqual([]);
});

test('typing, scrolling to the latest reply, and closing the keyboard keep the draft in view', async ({ page, mockAside }) => {
  const screen = requiredViewport(page);
  const messages = mockAside.messages.get(SESSION_A)!;
  for (let seq = 2; seq < 100; seq++) {
    const extraLine = seq % 7 === 0 ? '\n\n' + 'A longer response wraps over several lines. '.repeat(12) : '';
    messages.push({ seq, role: seq % 2 ? 'assistant' : 'user', ts: 1780000000000 + seq,
      blocks: [{ type: 'text', text: `Typing scroll turn ${seq}${extraLine}` }] });
  }
  await openChat(page);
  const scroller = page.locator('#chatScroll');
  const draft = page.getByRole('textbox', { name: 'Message' });
  await expect(scroller.getByText('Typing scroll turn 99', { exact: true })).toBeVisible();
  await draft.blur();
  const bottomGap = () => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(bottomGap).toBeLessThanOrEqual(3);
  const readOlderMessages = () => scroller.evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -220 }));
    el.scrollBy({ top: -el.clientHeight * 2, behavior: 'instant' });
  });
  await readOlderMessages();
  await expect.poll(bottomGap).toBeGreaterThan(screen.height);

  await draft.tap();
  const keyboard = { width: screen.width, height: screen.height - 292, offsetTop: 36,
    innerHeight: screen.height, layoutHeight: screen.height };
  await setViewport(page, keyboard);
  const visibleBottom = keyboard.offsetTop + keyboard.height;
  await expectKeyboardLayout(page, keyboard.offsetTop, visibleBottom);
  await draft.fill('An unsent draft while reading the replies');
  await expect.poll(bottomGap).toBeGreaterThan(screen.height);

  // Mirroring delivers a wheel gesture to the focused draft, even over the transcript.
  const wheelOnDraft = () => draft.dispatchEvent('wheel', { deltaY: 140, bubbles: true, cancelable: true });
  const gapBeforeWheel = await bottomGap();
  await wheelOnDraft();
  await expect.poll(bottomGap).toBeLessThan(gapBeforeWheel - 100);
  await expect(draft).toBeFocused();

  await draft.fill('A scrollable draft\n'.repeat(30));
  await expect.poll(() => draft.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  const gapWithTallDraft = await bottomGap();
  await wheelOnDraft();
  expect(await bottomGap()).toBeCloseTo(gapWithTallDraft, 0);
  await draft.fill('An unsent draft while reading the replies');

  const scroll = await scroller.evaluate(el => new Promise<{ maxReversal: number; distance: number }>(resolve => {
    const start = el.scrollTop;
    let previous = start;
    let maxReversal = 0;
    let frame = 0;
    function step() {
      maxReversal = Math.max(maxReversal, previous - el.scrollTop);
      previous = el.scrollTop;
      if (++frame > 28) { resolve({ maxReversal, distance: previous - start }); return; }
      el.scrollBy({ top: 80, behavior: 'instant' });
      requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }));
  expect(scroll.distance).toBeGreaterThan(screen.height);
  expect(scroll.maxReversal).toBeLessThanOrEqual(4);
  await expect.poll(bottomGap).toBeLessThanOrEqual(3);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('An unsent draft while reading the replies');

  await readOlderMessages();
  await page.getByRole('button', { name: 'Scroll to latest message' }).tap();
  await expect.poll(bottomGap).toBeLessThanOrEqual(3);
  await expect(draft).toBeFocused();
  await expectKeyboardLayout(page, keyboard.offsetTop, visibleBottom);

  // Input at the bottom must leave the latest reply pinned while the keyboard resizes.
  await wheelOnDraft();
  await setViewport(page, { ...keyboard, height: keyboard.height - 40 });
  await expectKeyboardLayout(page, keyboard.offsetTop, visibleBottom - 40);
  await expect.poll(bottomGap).toBeLessThanOrEqual(3);
  await setViewport(page, keyboard);
  await expectKeyboardLayout(page, keyboard.offsetTop, visibleBottom);

  // Focus can leave before iOS reports that the keyboard has finished closing.
  await draft.blur();
  await page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
  await expectKeyboardLayout(page, keyboard.offsetTop, visibleBottom);
  const closing = { ...keyboard, height: screen.height - 92, offsetTop: 12 };
  await setViewport(page, closing);
  await expectKeyboardLayout(page, closing.offsetTop, closing.offsetTop + closing.height);
  await setViewport(page, { ...keyboard, height: screen.height, offsetTop: 0 });
  await expectKeyboardLayout(page, 0, screen.height);
  await expect.poll(bottomGap).toBeLessThanOrEqual(3);

  await draft.tap();
  await setViewport(page, keyboard);
  await expectKeyboardLayout(page, keyboard.offsetTop, visibleBottom);
  await draft.blur();
  // A stale keyboard viewport must not leave the composer stuck if the final resize never arrives.
  await expect.poll(() => composerBottom(page), { timeout: 1500 }).toBe(screen.height);
  await expect.poll(bottomGap).toBeLessThanOrEqual(3);
  await expect(draft).toHaveValue('An unsent draft while reading the replies');
  expect(mockAside.socketMessages.filter(message => message.op === 'run' || message.op === 'continue')).toEqual([]);
});

function requiredViewport(page: Page) {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('A fixed mobile viewport is required.');
  return viewport;
}

async function setViewport(page: Page, values: ViewportValues, event: 'resize' | 'scroll' | false = 'resize') {
  await page.evaluate(({ values, event }) => window.__mockViewport.set(values, event), { values, event });
}

async function expectKeyboardLayout(page: Page, visibleTop: number, visibleBottom: number) {
  await expect.poll(() => composerBottom(page)).toBeCloseTo(visibleBottom, 0);
  await expect.poll(async () => await headerTop(page) - visibleTop).toBeCloseTo(0, 0);
}

async function composerBottom(page: Page) {
  const box = await page.locator('#composer').boundingBox();
  if (!box) throw new Error('Composer is not rendered.');
  return Math.round(box.y + box.height);
}

async function headerTop(page: Page) {
  const box = await page.locator('header').boundingBox();
  if (!box) throw new Error('Header is not rendered.');
  return Math.round(box.y);
}

async function shellBounds(page: Page) {
  return page.locator('#root > div').first().evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return { top: Math.round(bounds.top), height: Math.round(bounds.height) };
  });
}

test('one tap sends while the iOS input toolbar is present without a viewport resize', async ({ page, mockAside }) => {
  await openChat(page);
  const screen = requiredViewport(page);
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Send above the input toolbar');
  const send = page.getByRole('button', { name: 'Send message' });
  await expect.poll(async () => screen.height - ((await send.boundingBox())?.y ?? screen.height) - ((await send.boundingBox())?.height ?? 0)).toBeGreaterThanOrEqual(56);
  await send.tap();
  await expect(draft).toHaveValue('');
  await expect(draft).not.toBeFocused();
  await expect(page.getByText('Streamed assistant reply.')).toBeVisible();
  expect(mockAside.socketMessages.filter(message => message.op === 'continue')).toHaveLength(1);
});
