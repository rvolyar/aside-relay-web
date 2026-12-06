import type { Locator, Page, Route } from '@playwright/test';
import { BROWSER_TAB_ID, BROWSER_TAB_TITLE, BROWSER_TAB_URL, expect, SESSION_A, test } from '../fixture';

const CONTROL = `**/api/native/browser/tabs/${BROWSER_TAB_ID}/control?*`;
const browser = (page: Page) => page.getByRole('dialog', { name: 'Browser', exact: true });
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });
const heading = (scope: Locator, name: string) => scope.getByRole('heading', { name, exact: true });
const tabRow = (scope: Locator, id: string) => scope.locator(`button[data-browser-tab="${id}"]`);
let scenario = 101;
function caseId() { return 'W' + String(scenario++).padStart(3, '0'); }

async function selected(page: Page) {
  await page.goto(`/c/${SESSION_A}`);
  await page.getByRole('button', { name: `Open browser preview: ${BROWSER_TAB_TITLE}`, exact: true }).click();
  await expect(heading(browser(page), BROWSER_TAB_TITLE)).toBeVisible();
  return browser(page);
}

async function tabList(page: Page) {
  const view = await selected(page);
  await button(view, 'Back to tabs').click();
  await expect(tabRow(view, BROWSER_TAB_ID)).toBeVisible();
  return view;
}

async function listen(page: Page, reply?: (route: Route, count: number) => Promise<void>) {
  const commands: { data: unknown; url: URL }[] = [];
  await page.route(CONTROL, route => {
    commands.push({ data: route.request().postDataJSON(), url: new URL(route.request().url()) });
    return reply ? reply(route, commands.length) : route.fulfill({ json: { ok: true, url: BROWSER_TAB_URL, title: BROWSER_TAB_TITLE } });
  });
  return commands;
}

function assertScoped(commands: Awaited<ReturnType<typeof listen>>) {
  expect(commands.map(command => [command.url.searchParams.get('session'), command.url.searchParams.get('all')])).toEqual(
    commands.map(() => [SESSION_A, null]),
  );
}

async function readySurface(view: Locator) {
  const surface = button(view, 'Control browser page');
  const image = surface.locator('img');
  await expect(surface).toBeVisible();
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  return surface;
}

async function imageRect(surface: Locator) {
  await surface.scrollIntoViewIfNeeded();
  return surface.locator('img').evaluate(element => {
    const image = element as HTMLImageElement;
    const bounds = image.getBoundingClientRect();
    const scale = Math.min(bounds.width / image.naturalWidth, bounds.height / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    return { left: bounds.left + (bounds.width - width) / 2, top: bounds.top + (bounds.height - height) / 2, width, height };
  });
}

const remoteKeys = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space'];
for (const key of remoteKeys) {
  test(caseId() + ' Browser focused page forwards ' + key, async ({ page }) => {
    const commands = await listen(page);
    const view = await selected(page);
    const surface = await readySurface(view);
    await surface.press(key);
    await expect.poll(() => commands.map(command => command.data)).toEqual([{ action: 'key', key }]);
    assertScoped(commands);
    await expect(view).toBeVisible();
  });
}

const keyboardEdits = [
  { chord: 'a', data: { action: 'type', text: 'a' } },
  { chord: 'Shift+A', data: { action: 'type', text: 'A' } },
  { chord: 'Digit3', data: { action: 'type', text: '3' } },
  { chord: 'Slash', data: { action: 'type', text: '/' } },
  { chord: 'Comma', data: { action: 'type', text: ',' } },
  { chord: 'Meta+c' }, { chord: 'Control+c' }, { chord: 'Alt+x' }, { chord: 'Shift' }, { chord: 'F9' },
] as const;
for (const edit of keyboardEdits) {
  test(caseId() + ' Browser focused page handles the ' + edit.chord + ' keyboard chord', async ({ page }) => {
    const commands = await listen(page);
    const view = await selected(page);
    const surface = await readySurface(view);
    await surface.press(edit.chord);
    if ('data' in edit) await expect.poll(() => commands.map(command => command.data)).toEqual([edit.data]);
    else {
      await button(view, 'Press Enter').click();
      await expect.poll(() => commands.map(command => command.data)).toEqual([{ action: 'key', key: 'Enter' }]);
    }
    assertScoped(commands);
  });
}

const tapPoints = [[.15, .15], [.85, .15], [.15, .85], [.85, .85], [.5, .12], [.15, .5], [.5, .5]];
for (const [x, y] of tapPoints) {
  test(caseId() + ` Browser remote tap maps screenshot point ${x},${y}`, async ({ page, isMobile }) => {
    const commands = await listen(page);
    const surface = await readySurface(await selected(page));
    const rect = await imageRect(surface);
    const hit = { x: rect.left + rect.width * x, y: rect.top + rect.height * y };
    if (isMobile) await page.touchscreen.tap(Math.round(hit.x), Math.round(hit.y));
    else await page.mouse.click(hit.x, hit.y);
    await expect.poll(() => commands.map(command => command.data)).toEqual([
      { action: 'click', x: expect.closeTo(x, 1), y: expect.closeTo(y, 1) },
    ]);
    assertScoped(commands);
  });
}

for (const [dx, dy] of [[0, 31], [-30, 0], [35, 22], [13, -37]]) {
  test(caseId() + ` Browser drag sends one scroll gesture for ${dx},${dy}`, async ({ page }) => {
    const commands = await listen(page);
    const surface = await readySurface(await selected(page));
    const rect = await imageRect(surface);
    const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 2 });
    await page.mouse.up();
    await expect.poll(() => commands.map(command => command.data)).toEqual([
      { action: 'scroll', x: expect.closeTo(.5, 1), y: expect.closeTo(.5, 1), deltaX: -3 * dx || 0, deltaY: -3 * dy || 0 },
    ]);
  });
}

for (const wheel of [{ label: 'pixels', mode: 0, delta: 187 }, { label: 'lines', mode: 1, delta: -4 }, { label: 'extreme delta', mode: 0, delta: 10000 }]) {
  test(caseId() + ' Browser wheel normalizes ' + wheel.label, async ({ page }) => {
    const commands = await listen(page);
    const surface = await readySurface(await selected(page));
    const rect = await imageRect(surface);
    const result = Math.max(-4000, Math.min(4000, wheel.delta * (wheel.mode === 1 ? 16 : 1)));
    await surface.dispatchEvent('wheel', {
      deltaX: 0, deltaY: wheel.delta, deltaMode: wheel.mode,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
    });
    await expect.poll(() => commands.map(command => command.data)).toEqual([
      { action: 'scroll', x: expect.closeTo(.5, 1), y: expect.closeTo(.5, 1), deltaX: 0, deltaY: result },
    ]);
  });
}

for (const action of ['open and close', 'zoom and reset', 'send text in the expanded panel', 'preserve local destination'] as const) {
  test(caseId() + ' Browser expanded preview · ' + action, async ({ page }) => {
    const commands = await listen(page);
    const view = await selected(page);
    await button(view, 'Expand browser view').click();
    const preview = page.getByRole('dialog', { name: 'Browser preview', exact: true });
    await expect(preview).toBeVisible();

    if (action === 'zoom and reset') {
      await expect(button(preview, 'Zoom out')).toBeDisabled();
      await button(preview, 'Zoom in').click();
      await expect(button(preview, 'Zoom out')).toBeEnabled();
      await preview.getByRole('button', { name: /^Reset zoom,/ }).click();
      await expect(button(preview, 'Reset zoom, 100%')).toBeVisible();
    } else if (action === 'send text in the expanded panel') {
      await preview.getByRole('textbox', { name: 'Text to type in browser' }).fill('Expanded viewport sample');
      await button(preview, 'Type').click();
      await expect.poll(() => commands.map(command => command.data)).toEqual([{ action: 'type', text: 'Expanded viewport sample' }]);
    } else if (action === 'preserve local destination') {
      const link = preview.getByRole('link', { name: 'Open in your browser' });
      await expect(link).toHaveAttribute('href', BROWSER_TAB_URL);
      await expect(link).toHaveAttribute('rel', /noopener/);
    }
    await button(preview, 'Close browser preview').click();
    await expect(preview).toBeHidden();
    await expect(heading(view, BROWSER_TAB_TITLE)).toBeVisible();
  });
}

const textInputs = [
  { label: 'ASCII', text: 'Simple words' },
  { label: 'Korean input', text: '직접 입력' },
  { label: 'Arabic input', text: 'اختبار الواجهة' },
  { label: 'right-to-left punctuation', text: 'מספר 42?' },
  { label: 'emoji joiner', text: '👩‍💻 code' },
  { label: 'combining marks', text: 'Cafe\u0301' },
  { label: 'leading and trailing spaces', text: '   search term   ' },
  { label: 'literal JSON syntax', text: '{"query":"abc","count":4}' },
  { label: 'long form text', text: 'A longer browser-side input. '.repeat(80) },
  { label: 'keyboard form submit', text: 'Send by return', press: true },
  { label: 'transport error 503', text: 'Keep pending text', failure: 503 },
  { label: 'transport error 409', text: 'Conflict retry text', failure: 409 },
  { label: 'transport error 404', text: 'Text survived missing tab reply', failure: 404 },
  { label: 'invalid reply shape', text: 'Text survived malformed JSON', invalid: true },
] as const;
for (const inputCase of textInputs) {
  test(caseId() + ' Browser type bar preserves exact text · ' + inputCase.label, async ({ page, mockAside }) => {
    mockAside.allowConsoleError(/status of (409|404|503)/i);
    const fails = 'failure' in inputCase || 'invalid' in inputCase;
    const commands = await listen(page, (route, attempt) => {
      if (attempt === 1 && 'failure' in inputCase) return route.fulfill({ status: inputCase.failure, json: { error: 'Synthetic browser error' } });
      if (attempt === 1 && 'invalid' in inputCase) return route.fulfill({ json: null });
      return route.fulfill({ json: { ok: true, url: BROWSER_TAB_URL, title: BROWSER_TAB_TITLE } });
    });
    const view = await selected(page);
    const field = view.getByRole('textbox', { name: 'Text to type in browser' });
    await expect(button(view, 'Type')).toBeDisabled();
    await field.fill(inputCase.text);
    if ('press' in inputCase) await field.press('Enter');
    else await button(view, 'Type').click();
    await expect.poll(() => commands.map(command => command.data)).toEqual([{ action: 'type', text: inputCase.text }]);
    if (fails) {
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(field).toHaveValue(inputCase.text);
      await button(view, 'Type').click();
      await expect.poll(() => commands).toHaveLength(2);
    }
    await expect(field).toHaveValue('');
    assertScoped(commands);
  });
}

const addresses = [
  { label: 'https with query and hash', input: 'https://example.test/next?q=hello#section', expected: 'https://example.test/next?q=hello#section' },
  { label: 'http with port', input: 'http://docs.example.test:8080/a', expected: 'http://docs.example.test:8080/a' },
  { label: 'host casing and outer whitespace', input: '  HTTPS://EXAMPLE.TEST/path  ', expected: 'https://example.test/path' },
  { label: 'Unicode host', input: 'https://bücher.example.test/', expected: 'https://xn--bcher-kva.example.test/' },
  { label: 'Unicode path', input: 'https://example.test/写真', expected: 'https://example.test/%E5%86%99%E7%9C%9F' },
  { label: 'empty path canonicalized', input: 'https://example.test', expected: 'https://example.test/' },
  { label: 'preserve an encoded slash', input: 'https://example.test/a%2Fb', expected: 'https://example.test/a%2Fb' },
  { label: 'path with a literal space', input: 'https://example.test/test folder', expected: 'https://example.test/test%20folder' },
  { label: 'missing scheme', input: 'example.test/docs' },
  { label: 'unsupported non-web scheme', input: 'mailto:sample@example.test' },
  { label: 'blank after trimming', input: '  ' },
  { label: 'malformed web address', input: 'https://', enter: true },
];
for (const address of addresses) {
  test(caseId() + ' Browser address submission · ' + address.label, async ({ page }) => {
    const commands = await listen(page, route => route.fulfill({ json: { ok: true, url: address.expected, title: 'Matrix destination' } }));
    const view = await selected(page);
    const text = view.getByRole('textbox', { name: 'Website address' });
    await text.fill(address.input);
    if (address.enter) await text.press('Enter');
    else await button(view, 'Go to address').click();
    if (address.expected) {
      await expect.poll(() => commands.map(command => command.data)).toEqual([{ action: 'navigate', url: address.expected }]);
      await expect(heading(view, 'Matrix destination')).toBeVisible();
      await expect(text).toHaveValue(address.expected);
    } else {
      await expect(page.getByText('Enter a full http:// or https:// URL.', { exact: true })).toBeVisible();
      expect(commands).toHaveLength(0);
    }
  });
}

for (const library of ['History', 'Bookmarks'] as const) {
  for (const variant of ['open item', 'no items', 'query normalized', 'malformed response', '503 recovery by search', 'fallback title'] as const) {
    test(caseId() + ' Browser ' + library + ' · ' + variant, async ({ page, mockAside }) => {
      mockAside.allowConsoleError(/503/);
      const queries: URL[] = [];
      const opened: unknown[] = [];
      const url = 'https://matrix.example.test/research';
      await page.route('**/api/native/browser/library?*', route => {
        const endpoint = new URL(route.request().url());
        queries.push(endpoint);
        if (variant === 'malformed response') return route.fulfill({ json: { list: [] } });
        if (variant === '503 recovery by search' && !endpoint.searchParams.get('query')) {
          return route.fulfill({ status: 503, json: { error: 'Synthetic library error' } });
        }
        const items = variant === 'no items' ? [] : [
          { id: 'library-site', title: variant === 'fallback title' ? '' : 'Synthetic library item', url, visitCount: variant === 'fallback title' ? -1 : 17 },
        ];
        return route.fulfill({ json: { items } });
      });
      await page.route('**/api/tabs?*', route => {
        if (route.request().method() !== 'POST') return route.fallback();
        opened.push(route.request().postDataJSON());
        return route.fulfill({ json: { tab: mockAside.tabs[0] } });
      });
      const view = await tabList(page);
      await button(view, library).click();
      const mode = library.toLowerCase();
      await expect.poll(() => queries.some(query => query.searchParams.get('kind') === mode)).toBe(true);
      expect(queries[0].searchParams.get('session')).toBe(SESSION_A);

      if (variant === 'query normalized' || variant === '503 recovery by search') {
        if (variant === '503 recovery by search') await expect(view.getByText('Could not load browser data', { exact: true })).toBeVisible();
        await view.getByRole('textbox', { name: 'Search tabs' }).fill('  Research sample  ');
        await expect.poll(() => queries.at(-1)?.searchParams.get('query')).toBe('Research sample');
        await expect(view.getByText('Synthetic library item', { exact: true })).toBeVisible();
        await expect(view.getByText('Could not load browser data', { exact: true })).toHaveCount(0);
      } else if (variant === 'no items') {
        await expect(view.getByText('No ' + mode, { exact: true })).toBeVisible();
      } else if (variant === 'malformed response') {
        await expect(view.getByText('Could not load browser data', { exact: true })).toBeVisible();
      } else if (variant === 'fallback title') {
        await expect(view.getByRole('button', { name: /matrix\.example\.test/ })).toBeVisible();
        await expect(view.getByText('-1 visits')).toHaveCount(0);
      } else {
        if (library === 'History') await expect(view.getByText('17 visits', { exact: true })).toBeVisible();
        await view.getByRole('button', { name: /Synthetic library item/ }).click();
        await expect.poll(() => opened).toEqual([{ url }]);
        await expect(tabRow(view, BROWSER_TAB_ID)).toBeVisible();
      }
    });
  }
}

for (const action of ['search title', 'search URL', 'search no matches', 'switch scope', 'asleep', 'focus', 'duplicate', 'close canceled', 'close failure', 'discard local URL'] as const) {
  test(caseId() + ' Browser tab lifecycle · ' + action, async ({ page, mockAside }) => {
    const calls: unknown[] = [];
    mockAside.allowConsoleError(/503/);
    if (action === 'asleep') mockAside.tabs[0].loaded = false;
    await page.route('**/api/tabs?*', route => {
      const req = route.request();
      if (req.method() === 'POST') {
        calls.push(req.postDataJSON());
        return route.fulfill({ json: { tab: mockAside.tabs[0] } });
      }
      return route.fallback();
    });
    await page.route(`**/api/tabs/${BROWSER_TAB_ID}/focus?*`, route => {
      calls.push('focus');
      return route.fulfill({ json: { ok: true } });
    });
    await page.route(`**/api/tabs/${BROWSER_TAB_ID}?*`, route => {
      if (route.request().method() === 'DELETE') {
        calls.push('delete');
        return route.fulfill({ status: 503, json: { error: 'Synthetic close failure' } });
      }
      return route.fallback();
    });
    const fromList = action.startsWith('search') || action === 'switch scope' || action === 'discard local URL';
    const view = fromList ? await tabList(page) : await selected(page);
    if (action === 'switch scope') {
      await button(view, 'Show all').click();
      await expect(button(view, 'Chat tabs')).toBeVisible();
      await expect.poll(() => mockAside.calls.some(call => call.path === `/api/tabs?refresh=true&session=${SESSION_A}&all=true`)).toBe(true);
      await button(view, 'Chat tabs').click();
      await expect(button(view, 'Show all')).toBeVisible();
    } else if (action.startsWith('search')) {
      const search = view.getByRole('textbox', { name: 'Search tabs' });
      await search.fill(action === 'search title' ? '  STREAMING DOC  ' : action === 'search URL' ? 'example.com/docs' : 'no such tab');
      if (action === 'search no matches') {
        await expect(view.getByText('No matching tabs', { exact: true })).toBeVisible();
        await expect(tabRow(view, BROWSER_TAB_ID)).toHaveCount(0);
      } else await expect(tabRow(view, BROWSER_TAB_ID)).toBeVisible();
    } else if (action === 'discard local URL') {
      await button(view, 'Open a tab').click();
      const form = page.getByRole('dialog', { name: 'Open a tab', exact: true });
      await form.getByRole('textbox', { name: 'Website address' }).fill('https://cancel.example.test/');
      await button(form, 'Cancel').click();
      await expect(form).toBeHidden();
      expect(calls).toEqual([]);
    } else if (action === 'asleep') {
      await expect(view.getByText('This tab is asleep', { exact: true })).toBeVisible();
      await expect(button(view, 'Back')).toBeDisabled();
      await expect(button(view, 'Go to address')).toBeDisabled();
    } else {
      await view.getByText('Tab actions', { exact: true }).click();
      if (action === 'focus') {
        await button(view, 'Focus in Aside').click();
        await expect.poll(() => calls).toEqual(['focus']);
      } else if (action === 'duplicate') {
        await button(view, 'Duplicate tab').click();
        await expect.poll(() => calls).toEqual([{ url: BROWSER_TAB_URL }]);
      } else {
        await button(view, 'Close tab').click();
        const confirmation = page.getByRole('dialog', { name: 'Close this tab?', exact: true });
        await button(confirmation, action === 'close canceled' ? 'Cancel' : 'Close tab').click();
        await expect(confirmation).toBeHidden();
        if (action === 'close failure') {
          await expect(page.getByRole('alert')).toBeVisible();
          expect(calls).toEqual(['delete']);
        } else expect(calls).toEqual([]);
        await expect(heading(view, BROWSER_TAB_TITLE)).toBeVisible();
      }
    }
  });
}
