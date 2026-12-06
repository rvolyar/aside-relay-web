import { expect, SESSION_A, SESSION_B, test } from './fixture';

test('idle history warmup is canceled when the page hides and resumes on return', async ({ page, mockAside }) => {
  mockAside.tabs = [];
  await page.addInitScript(target => {
    const fetchPage = window.fetch;
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
      if (url.pathname.endsWith('/sessions/' + target + '/messages') && url.searchParams.get('tail') === '48') {
        const root = document.documentElement;
        const count = Number(root.dataset.warmups ?? 0) + 1;
        root.dataset.warmups = String(count);
        if (count === 1) {
          // Hold the first fetch until the app aborts it, regardless of browser timing.
          return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => {
            root.dataset.warmupAborted = 'yes';
            reject(new DOMException('Aborted by the app', 'AbortError'));
          }, { once: true }));
        }
      }
      return fetchPage(input, init);
    };
  }, SESSION_B);
  await page.goto('/c/' + SESSION_A);
  await expect(page.getByText('Hello from the assistant.')).toBeVisible();
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-warmups', '1');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect(html).toHaveAttribute('data-warmup-aborted', 'yes');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(html).toHaveAttribute('data-warmups', '2');
  await expect(page.getByText('Hello from the assistant.')).toBeVisible();
  await expect(page).toHaveURL('/c/' + SESSION_A);
});
