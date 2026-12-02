import { test, expect, SESSION_A, SESSION_B } from './fixture';

test('notification navigation keeps the shell and loads inside the conversation', async ({ page }) => {
  let release: () => void = () => {};
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/sessions/${SESSION_B}/messages**`, async route => {
    await waiting;
    await route.fallback();
  });
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('article', { name: 'Response' })).toBeVisible();
  await page.evaluate(id => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
      data: { type: 'open-conversation', url: `${location.origin}/c/${id}` },
    }));
  }, SESSION_B);
  await expect(page).toHaveURL(new RegExp(`/c/${SESSION_B}$`));
  await expect(page.locator('main').getByRole('status').filter({ hasText: 'Loading messages' })).toBeVisible();
  await expect(page.locator('header')).toBeVisible();
  await expect(page.locator('#composer')).toBeVisible();
  release();
  await expect(page.getByRole('article', { name: 'Response' })).toContainText('I am waiting for approval.');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lastSession'))).toBe(SESSION_B);
});

test('conversation remains at the bottom through composer focus and viewport resize', async ({ page, mockAside }) => {
  const messages = mockAside.messages.get(SESSION_A)!;
  for (let seq = 2; seq < 80; seq += 1) {
    messages.push({ seq, role: seq % 2 ? 'assistant' : 'user', ts: Date.now() + seq,
      responseId: seq % 2 ? `viewport-response-${seq}` : undefined,
      blocks: [{ type: 'text', text: `Viewport message ${seq}\nSecond line of message ${seq}.` }] });
  }
  await page.goto(`/c/${SESSION_A}`);
  const last = page.getByRole('article', { name: 'Response' }).last();
  await expect(last).toContainText('Viewport message 79');
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('A fixed viewport is required for this scenario.');
  const bottomGap = () => page.locator('#chatScroll').evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Multiline draft\nSecond draft line');
  await page.setViewportSize({ width: viewport.width, height: Math.max(400, viewport.height - 300) });
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await composer.blur();
  await page.setViewportSize(viewport);
  await expect.poll(bottomGap).toBeLessThanOrEqual(4);
  await expect(composer).toHaveValue('Multiline draft\nSecond draft line');
  await expect(last).toBeVisible();
  const header = await page.locator('header').boundingBox();
  expect(header?.y).toBe(0);
});

test('scrolling to the top loads multiple older history pages in order', async ({ page }) => {
  const messages = Array.from({ length: 825 }, (_, seq) => ({
    seq, role: seq % 2 ? 'assistant' : 'user', ts: Date.now() + seq,
    blocks: [{ type: 'text', text: `History turn ${seq}` }],
  }));
  const historyCursors: number[] = [];
  await page.route(`**/api/sessions/${SESSION_A}/messages?*`, route => {
    const query = new URL(route.request().url()).searchParams;
    const before = Number(query.get('before') ?? messages.length);
    const tail = Number(query.get('tail'));
    const start = Math.max(0, before - tail);
    if (query.has('before')) historyCursors.push(before);
    return route.fulfill({ json: { sessionId: SESSION_A, messages: messages.slice(start, before),
      offset: 0, nextSeq: before, running: false, hasOlder: start > 0 } });
  });

  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByText('History turn 824', { exact: true })).toBeVisible();
  const scroller = page.locator('#chatScroll');
  await scroller.press('Home');
  await expect.poll(() => historyCursors).toEqual([425]);
  await expect(page.getByText('History turn 425', { exact: true })).toBeVisible();
  await scroller.press('Home');
  await expect.poll(() => historyCursors).toEqual([425, 25]);
  await expect(page.getByText('History turn 25', { exact: true })).toBeVisible();
  await scroller.press('Home');
  await expect(page.getByText('History turn 0', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Scroll to latest message' }).click();
  await expect(page.getByText('History turn 824', { exact: true })).toBeVisible();
});

test('history loads before the top and keeps the visible message in place', async ({ page }) => {
  const messages = Array.from({ length: 825 }, (_, seq) => ({
    seq, role: seq % 2 ? 'assistant' : 'user', ts: Date.now() + seq,
    blocks: [{ type: 'text', text: `Mixed history ${seq}${seq % 5 === 0 ? '\n\n' + 'A longer paragraph with more content. '.repeat(15) : ''}` }],
  }));
  const requested: number[] = [];
  let release = () => {};
  const loading = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/sessions/${SESSION_A}/messages?*`, async route => {
    const query = new URL(route.request().url()).searchParams;
    const before = Number(query.get('before') ?? messages.length);
    const start = Math.max(0, before - Number(query.get('tail')));
    if (query.has('before')) { requested.push(before); await loading; }
    await route.fulfill({ json: { sessionId: SESSION_A, messages: messages.slice(start, before),
      offset: 0, nextSeq: before, running: false, hasOlder: start > 0 } });
  });

  const scroller = page.locator('#chatScroll');
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByText('Mixed history 824', { exact: true })).toBeVisible();
  expect(requested).toEqual([]);
  await scroller.evaluate(element => {
    element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 }));
    element.scrollTo({ top: element.clientHeight * 1.5, behavior: 'instant' });
  });

  try {
    await expect.poll(() => requested, { timeout: 1800 }).toEqual([425]);
    const anchor = await scroller.evaluate(async element => {
      const viewport = element.getBoundingClientRect();
      let previous: { id: string | undefined; top: number } | undefined;
      let settledFrames = 0;
      for (let frame = 0; frame < 40; frame += 1) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const row = [...element.querySelectorAll<HTMLElement>('[data-message-id]')].find(item => {
          const bounds = item.getBoundingClientRect();
          return bounds.bottom > viewport.top + viewport.height / 2 && bounds.top < viewport.bottom;
        });
        const current = row && { id: row.dataset.messageId, top: row.getBoundingClientRect().top };
        settledFrames = current && current.id === previous?.id && current.top === previous?.top ? settledFrames + 1 : 0;
        if (current && settledFrames >= 5) return current;
        previous = current;
      }
      throw new Error('The visible row did not settle');
    });
    const row = scroller.locator(`[data-message-id="${anchor.id}"]`);
    release();
    await expect.poll(() => scroller.evaluate(element => element.scrollTop / element.clientHeight)).toBeGreaterThan(3);
    await expect.poll(async () => Math.abs(((await row.boundingBox())?.y ?? -10000) - anchor.top)).toBeLessThanOrEqual(4);
    expect(requested).toEqual([425]);
  } finally { release(); }
});

test('returning to the app preserves an older reading position', async ({ page, mockAside }) => {
  const messages = mockAside.messages.get(SESSION_A)!;
  for (let seq = 2; seq < 65; seq += 1) {
    messages.push({ seq, role: seq % 2 ? 'assistant' : 'user', ts: Date.now() + seq,
      blocks: [{ type: 'text', text: `Reading position ${seq}` }] });
  }
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByText('Reading position 64', { exact: true })).toBeVisible();
  const scroller = page.locator('#chatScroll');
  await scroller.evaluate(element => {
    element.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    element.scrollBy({ top: -element.clientHeight / 2, behavior: 'instant' });
  });
  await expect(page.getByRole('button', { name: 'Scroll to latest message' })).toBeVisible();
  const scrollTop = await scroller.evaluate(async element => {
    let previous = element.scrollTop;
    let steadyFrames = 0;
    for (let frame = 0; frame < 40 && steadyFrames < 6; frame += 1) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const next = element.scrollTop;
      steadyFrames = next === previous ? steadyFrames + 1 : 0;
      previous = next;
    }
    return previous;
  });
  await page.evaluate(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pageshow'));
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeCloseTo(scrollTop, 0);
  await expect(page.getByRole('button', { name: 'Scroll to latest message' })).toBeVisible();
});
