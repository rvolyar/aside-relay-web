import { expect, SESSION_A, test } from './fixture';

test('a prefetched history page waits until scrolling settles before shifting the transcript', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  const messages = Array.from({ length: 825 }, (_, seq) => ({
    seq, role: seq % 2 ? 'assistant' : 'user', ts: 1780000000000 + seq,
    blocks: [{ type: 'text', text: `Long chat turn ${seq}` + (seq % 7 === 0 ? '\n\n' + 'A paragraph that wraps to several lines on a phone. '.repeat(17) : '') }],
  }));
  let releasePage = () => {};
  const holdPage = new Promise<void>(resolve => { releasePage = resolve; });
  let requested = false;
  await page.route(`**/api/sessions/${SESSION_A}/messages?*`, async route => {
    const query = new URL(route.request().url()).searchParams;
    const end = Number(query.get('before') ?? messages.length);
    const start = Math.max(0, end - Number(query.get('tail')));
    if (query.has('before')) {
      requested = true;
      await holdPage;
    }
    await route.fulfill({ json: { sessionId: SESSION_A, messages: messages.slice(start, end),
      offset: messages.length, nextSeq: messages.length, running: false, hasOlder: start > 0 } });
  });
  const scroller = page.locator('#chatScroll');
  try {
    await page.goto(`/c/${SESSION_A}`);
    await expect(page.getByText('Long chat turn 824', { exact: true })).toBeVisible();
    await scroller.evaluate(element => {
      element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -80 }));
      element.scrollTo({ top: element.clientHeight * 1.5, behavior: 'instant' });
    });
    await expect.poll(() => requested).toBe(true);
    await expect(scroller.getByRole('button', { name: 'Loading older messages…' })).toBeAttached();
    const activeScroll = scroller.evaluate(element => new Promise<{ initial: number; loadingStayed: boolean }>(resolve => {
      const initial = element.scrollHeight;
      let loadingStayed = true;
      let frames = 0;
      function move() {
        const direction = frames % 16 < 8 ? -1 : 1;
        element.scrollBy({ top: direction * 9, behavior: 'instant' });
        loadingStayed &&= !!element.querySelector('button[aria-busy="true"]');
        if (++frames < 40) requestAnimationFrame(move);
        else resolve({ initial, loadingStayed });
      }
      element.addEventListener('scroll', () => { element.dataset.testScrolling = '1'; }, { once: true });
      requestAnimationFrame(move);
    }));
    await expect(scroller).toHaveAttribute('data-test-scrolling', '1');
    const received = page.waitForResponse(response => response.ok() && new URL(response.url()).searchParams.has('before'));
    releasePage();
    await received;
    const { initial, loadingStayed } = await activeScroll;
    expect(loadingStayed, 'the older page remains pending through the active scroll').toBe(true);
    await expect(scroller.getByRole('button', { name: 'Load older messages' })).toBeAttached();
    await expect.poll(() => scroller.evaluate((element, initialHeight) =>
      (element.scrollHeight - initialHeight) / element.clientHeight, initial)).toBeGreaterThan(4);
  } finally {
    releasePage();
  }
});
