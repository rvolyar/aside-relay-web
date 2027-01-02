import type { Page } from '@playwright/test';
import { expect, SESSION_A, SESSION_B, test } from './fixture';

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

test('sidebar search keeps its shape and results above the iPhone keyboard', async ({ page, mockAside }) => {
  const screen = { width: 402, height: 874 };
  await page.setViewportSize(screen);
  await openChat(page);
  const resting = { ...screen, offsetTop: 0, innerHeight: screen.height, layoutHeight: screen.height };
  await setViewport(page, resting);
  await page.getByRole('button', { name: 'Open conversations' }).tap();
  const drawer = page.getByRole('dialog', { name: 'Conversation menu' });
  const sidebar = drawer.getByRole('complementary', { name: 'Conversations' });
  const search = sidebar.getByRole('textbox', { name: 'Search conversations' });
  const initialWidth = await search.evaluate(input => input.clientWidth);
  await search.tap();
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS('outline-style', 'none');
  await setViewport(page, { ...resting, height: 458 });
  await expect.poll(() => drawer.evaluate(element => element.getBoundingClientRect().bottom)).toBeCloseTo(458, 0);
  await expect(sidebar.getByRole('button', { name: 'Settings' })).toBeHidden();

  const query = mockAside.sessions[0].title;
  await search.fill(query);
  await expect(sidebar.getByText(query, { exact: true })).toBeVisible();
  expect(await search.evaluate(input => input.clientWidth)).toBe(initialWidth);
  await sidebar.getByRole('button', { name: 'Clear search' }).tap();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  expect(await search.evaluate(input => input.clientWidth)).toBe(initialWidth);

  await search.fill(query);
  await search.press('Enter');
  await expect(search).not.toBeFocused();
  await expect(search).toHaveValue(query);
  await setViewport(page, resting);
  await expect.poll(() => drawer.evaluate(element => element.getBoundingClientRect().bottom)).toBeCloseTo(screen.height, 0);
  await expect(sidebar.getByRole('button', { name: 'Settings' })).toBeVisible();
});

test('the phone transcript scrolls behind the transparent controls and ends above them', async ({ page, mockAside }, testInfo) => {
  const screen = requiredViewport(page);
  mockAside.workspace = {
    status: 'idle',
    children: Array.from({ length: 8 }, (_, index) => ({ id: `dockagent000${index}`, title: `Agent ${index + 1}`, status: 'idle' })),
  };
  const messages = mockAside.messages.get(SESSION_A)!;
  for (let seq = 2; seq < 30; seq++) {
    messages.push({ seq, role: 'assistant', ts: 1780000000000 + seq,
      blocks: [{ type: 'text', text: `Transcript line ${seq}\n\n${'The message stays visible as the conversation scrolls behind the controls. '.repeat(6)}` }] });
  }
  const latest = 'The latest reply stays clear of the controls.';
  messages.push({ seq: 30, role: 'assistant', ts: 1780000000030, blocks: [{ type: 'text', text: latest }] });
  await openChat(page);

  const scroller = page.locator('#chatScroll');
  const dock = page.locator('#chat-dock');
  const agent = page.getByRole('button', { name: /^Open agents/ });
  const draft = page.getByRole('textbox', { name: 'Message' });
  const scrollBottom = async () => { const box = (await scroller.boundingBox())!; return box.y + box.height; };
  const bottomGap = () => scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  const expectLatestAboveDock = async () => {
    await expect.poll(bottomGap).toBeLessThanOrEqual(3);
    const latestBox = (await scroller.getByText(latest).boundingBox())!;
    const dockBounds = (await dock.boundingBox())!;
    expect(latestBox.y + latestBox.height).toBeLessThanOrEqual(dockBounds.y);
    return dockBounds;
  };
  const readOlderMessages = () => scroller.evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -200 }));
    el.scrollTop -= 240;
  });
  await expect(agent).toHaveText(/8 agents/);
  await expect(page.getByRole('region', { name: 'Browser preview' })).toBeVisible();
  await expect.poll(scrollBottom).toBeCloseTo(screen.height, 0);
  const dockBounds = await expectLatestAboveDock();
  await expect(page.locator('#composer')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  await readOlderMessages();
  const arrow = page.getByRole('button', { name: 'Scroll to latest message' });
  await expect(arrow).toBeVisible();
  await expect.poll(async () => { const box = (await arrow.boundingBox())!; return box.y + box.height; }).toBeLessThanOrEqual(dockBounds.y);
  await expect.poll(() => agent.evaluate(el => {
    const box = el.getBoundingClientRect();
    return !!document.elementFromPoint(28, box.y + box.height / 2)?.closest('#chatScroll article');
  })).toBe(true);
  await testInfo.attach('conversation behind the transparent dock', { body: await page.screenshot(), contentType: 'image/png' });

  await agent.tap();
  const details = page.getByRole('dialog', { name: 'Agents' });
  await expect(details).toContainText('Agent 1');
  await details.getByRole('button', { name: 'Close' }).tap();
  await expect(details).toBeHidden();
  await arrow.tap();
  await expect.poll(bottomGap).toBeLessThanOrEqual(3);
  await draft.tap();
  const keyboard = { width: screen.width, height: screen.height - 290, offsetTop: 0, innerHeight: screen.height, layoutHeight: screen.height };
  await setViewport(page, keyboard);
  await expectKeyboardLayout(page, 0, keyboard.height);
  await expect.poll(scrollBottom).toBeCloseTo(keyboard.height, 0);
  await expectLatestAboveDock();
  await expect(page.locator('#composer')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const activity = dock.getByRole('button', { name: /Activity, 8 agents/ });
  await expect(activity).toBeInViewport({ ratio: 1 });

  await draft.fill('Keep this while I read earlier messages');
  const keyboardDock = await expectLatestAboveDock();
  await readOlderMessages();
  await expect.poll(bottomGap).toBeGreaterThan(100);
  await expect(arrow).toBeVisible();
  await expect.poll(async () => { const box = (await arrow.boundingBox())!; return box.y + box.height; }).toBeLessThanOrEqual(keyboardDock.y);
  await expect.poll(() => activity.evaluate(el => {
    const box = el.getBoundingClientRect();
    return !!document.elementFromPoint(28, box.y + box.height / 2)?.closest('#chatScroll article');
  })).toBe(true);
  await testInfo.attach('conversation behind the keyboard-open dock', { body: await page.screenshot(), contentType: 'image/png' });

  await arrow.tap();
  await expectLatestAboveDock();
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('Keep this while I read earlier messages');
});

test('opening and revisiting a conversation shows its latest reply without focusing its draft', async ({ page, mockAside }) => {
  for (const [id, title] of [[SESSION_A, 'Alpha'], [SESSION_B, 'Bravo']]) {
    const messages = mockAside.messages.get(id)!;
    for (let seq = 2; seq < 62; seq++) {
      messages.push({ seq, role: seq % 2 ? 'assistant' : 'user', ts: 1780000000000 + seq,
        blocks: [{ type: 'text', text: `${title} message ${seq}` }] });
    }
  }
  await openChat(page);
  const draft = page.getByRole('textbox', { name: 'Message' });
  const scroller = page.locator('#chatScroll');
  const expectLatest = async (title: string) => {
    await expect(scroller.getByText(`${title} message 61`, { exact: true })).toBeInViewport();
    await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(3);
    await expect(draft).not.toBeFocused();
  };
  await expectLatest('Alpha');
  const screen = requiredViewport(page);
  const resting = { ...screen, offsetTop: 0, innerHeight: screen.height, layoutHeight: screen.height };
  await draft.tap();
  await draft.fill('Keep this unsent draft');
  await setViewport(page, { ...resting, height: screen.height - 280 });
  await expectKeyboardLayout(page, 0, screen.height - 280);

  async function selectChat(id: string) {
    await page.getByRole('button', { name: 'Open conversations' }).tap();
    await setViewport(page, resting);
    await page.getByRole('dialog', { name: 'Conversation menu' }).locator(`button[data-session-id="${id}"]`).tap();
    await expect(page).toHaveURL(new RegExp(`/c/${id}$`));
    await expectKeyboardLayout(page, 0, screen.height);
  }
  await selectChat(SESSION_B);
  await expectLatest('Bravo');
  await selectChat(SESSION_A);
  await expectLatest('Alpha');
  await expect(draft).toHaveValue('Keep this unsent draft');
});

for (const width of [390, 320, 360]) {
  test(`keyboard leaves activity, Browser, and model in one row at ${width}px`, async ({ page, mockAside }, testInfo) => {
    const visibleHeight = width === 320 ? 250 : 370;
    const useLargeTextAndHaptics = width === 360;
    await page.setViewportSize({ width, height: 780 });
    if (useLargeTextAndHaptics) await page.addInitScript(() => {
      localStorage.setItem('asideTextSize', '200');
      localStorage.setItem('asideRelaySendHaptics', 'on');
    });
    mockAside.workspace = {
      status: 'suspended',
      summary: 'Reviewed the source material.',
      children: [{ id: SESSION_B, title: 'Compare sources', status: 'running' }],
      todos: [{ id: 'check', title: 'Check the latest reply', status: 'in_progress' }],
      outputs: [{ id: 'result', name: 'result.txt' }],
      suspension: { kind: 'approval', toolCallId: 'test-browser-approval', request: { scope: { type: 'browser', action: 'read' } } },
    };
    await openChat(page);
    const footer = page.locator('#composer');
    const draft = page.getByRole('textbox', { name: 'Message' });
    const workspace = page.getByRole('complementary', { name: 'Session workspace' });
    await expect(workspace.getByRole('button', { name: /Open agents/ })).toBeVisible();
    await draft.tap();
    await draft.fill('Short reply');
    await setViewport(page, { width, height: visibleHeight, offsetTop: 0, innerHeight: 780, layoutHeight: 780 });
    await expectKeyboardLayout(page, 0, visibleHeight);

    const activity = footer.getByRole('button', { name: /Activity, 1 agent, 1 active/ });
    const browser = footer.getByRole('button', { name: 'Open browser' });
    const model = footer.getByRole('button', { name: /Choose model/ });
    const send = footer.getByRole('button', { name: 'Send message' });
    for (const control of [activity, browser, model, send]) await expect(control).toBeInViewport({ ratio: 1 });
    const row = (await Promise.all([activity, browser, model].map(control => control.boundingBox()))).map(box => box!);
    for (const box of row) {
      expect(box.y).toBeCloseTo(row[0].y, 0);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    expect(Math.abs((await send.boundingBox())!.y - (await draft.boundingBox())!.y)).toBeLessThan(8);
    expect((await footer.boundingBox())!.height).toBeLessThan(useLargeTextAndHaptics ? 112 : 95);
    await expect(workspace.getByRole('button', { name: 'Approval needed Respond' })).toBeVisible();
    await expect(workspace.getByRole('button', { name: /Open agents/ })).toHaveCount(0);
    await testInfo.attach('compact composer', { body: await footer.screenshot(), contentType: 'image/png' });

    await draft.fill('Keep typing on a small screen\n'.repeat(12));
    await expect.poll(async () => (await draft.boundingBox())!.height).toBeLessThanOrEqual(width === 320 ? 48 : 76);
    await expect.poll(() => draft.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    if (useLargeTextAndHaptics) await activity.locator('xpath=following-sibling::input[@data-haptic-target]').tap();
    else await activity.tap();
    const details = page.getByRole('dialog', { name: 'Activity' });
    await expect(details.getByText('Compare sources')).toBeVisible();
    await expect(details.getByText('Check the latest reply')).toBeVisible();
    await expect(details.getByText('Reviewed the source material.')).toBeVisible();
    await expect(details.getByRole('button', { name: 'View outputs (1)' })).toBeVisible();
    await setViewport(page, { width, height: 780, offsetTop: 0, innerHeight: 780, layoutHeight: 780 });
    await details.getByRole('button', { name: 'Open & follow up' }).tap();
    await expect(page).toHaveURL(new RegExp(`/c/${SESSION_B}$`));
    await expect(details).toBeHidden();
    await expect(draft).not.toBeFocused();
  });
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
