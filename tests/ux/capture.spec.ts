import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { SESSION_A, expect, test, type MockAside } from '../e2e/fixture';

const titles = {
  chat: 'Weekend in the Catskills',
  browser: 'River Trail State Park',
};
const tabUrl = 'https://parks.example/river-trail';
const first = 'Can you compare two easy walks near the cabin for Saturday morning? We need parking and a short route.';
const reply = "### My pick is River Trail\n\nStart by 9:30 a.m. for easier parking. The route follows the water and has several spots to turn back.\n\n| Walk | Distance | Good for |\n| --- | ---: | --- |\n| River Trail | 2.1 mi | A flat loop by the water |\n| Fern Hollow | 1.4 mi | A short, shady out-and-back |\n\n**Bring:** water, a light layer, and shoes with grip.\n\nCheck the park notice the evening before for any trail closures.";
const runningPrompt = 'Can you verify the weekend hours and check the latest trail notice?';
const output = process.env.RELAY_UX_SHOTS || '/private/tmp/relay-mobile-ux-shots';

function seed(mock: MockAside, { browser = false, working = false } = {}) {
  const stamp = 1780000000000;
  mock.sessions[0].title = titles.chat;
  mock.sessions[1].title = 'Home office lighting';
  mock.sessions[2].title = 'Film scene notes';
  mock.sessions[3].title = 'Weekend groceries';
  mock.sessions[4].title = 'Summer reading list';
  mock.tabs = browser
    ? [{ ...mock.tabs[0], title: titles.browser, url: tabUrl }]
    : [];
  mock.workspace = { status: 'idle', agents: [], todos: [], outputs: [] };
  mock.messages.set(SESSION_A, [
    { seq: 0, role: 'user', ts: stamp, blocks: [{ type: 'text', text: first }] },
    { seq: 1, role: 'assistant', ts: stamp + 1, blocks: [{ type: 'text', text: reply }], responseId: 'ux-response' },
  ]);
  if (!working) return;
  mock.running.add(SESSION_A);
  mock.sessions[0].status = 'running';
  mock.messages.get(SESSION_A)?.push(
    { seq: 2, role: 'user', ts: stamp + 2, blocks: [{ type: 'text', text: runningPrompt }] },
    { seq: 3, role: 'assistant', ts: stamp + 3, blocks: [
      { type: 'toolCall', id: 'ux-tab-open', name: 'webfetch', args: { title: 'Check the park notice', url: tabUrl } },
      { type: 'toolCall', id: 'ux-agent', name: 'subagent', args: { action: 'spawn', session_id: 'ux-agent-active01', description: 'Verify parking and hours' } },
    ] },
  );
  mock.workspace = {
    status: 'running', summary: 'Checking official park information.',
    children: [{ id: 'ux-agent-active01', title: 'Verify parking and hours', status: 'running' }, { id: 'ux-agent-finished02', title: 'Compare route lengths', status: 'idle' }],
    subagents: [{ sessionId: 'ux-agent-active01', description: 'Verify parking and hours', isRunning: true }, { sessionId: 'ux-agent-finished02', description: 'Compare route lengths', isRunning: false }],
    todos: [{ id: 'routes', title: 'Compare route lengths', status: 'completed' }, { id: 'hours', title: 'Verify opening hours', status: 'in_progress' }],
    outputs: [],
  };
}

async function shoot(page: Page, name: string) {
  await mkdir(output, { recursive: true });
  if (process.env.RELAY_UX_GLASS === '1') await expect(page.locator('#composer .relay-glass-layer')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(output, name + '.png'), scale: 'css', animations: 'disabled' });
}

async function parkPreview(page: Page) {
  const website = await page.context().newPage();
  await website.setViewportSize({ width: 960, height: 620 });
  await website.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><style>
    *{box-sizing:border-box}body{margin:0;font:20px system-ui;color:#17382d;background:#f9f7ee}
    nav{padding:22px 40px;background:#143c30;color:#fff;display:flex;justify-content:space-between}
    main{padding:40px}header{padding:30px 32px;background:#dfebd9;border-radius:18px}
    h1{font:54px Georgia;margin:0 0 12px}p{margin:0;line-height:1.45}ul{display:flex;gap:18px;padding:0;list-style:none}
    li{background:white;padding:18px;flex:1;border-radius:12px}small{color:#426156}
    aside{background:#f1e4be;padding:18px;border-radius:10px;font-size:18px}
  </style><nav><strong>NY State Parks</strong><span>Trails &nbsp; · &nbsp; Visit</span></nav><main>
  <header><h1>River Trail State Park</h1><p>A quiet loop along the river, with picnic spots and visitor parking.</p></header>
  <ul><li><small>Trail length</small><br><b>2.1 miles</b></li><li><small>Open daily</small><br><b>8 a.m. – Sunset</b></li><li><small>Parking</small><br><b>Main entrance</b></li></ul>
  <aside><b>Trail notice</b> &nbsp; The footbridge near mile 1 is open.</aside></main>`);
  const image = await website.screenshot({ type: 'jpeg', scale: 'css' });
  await website.close();
  await page.route('**/api/tabs/**/shot?*', route => route.fulfill({ body: image, contentType: 'image/jpeg' }));
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  if (process.env.RELAY_UX_GLASS === '1') {
    await page.addInitScript(() => localStorage.setItem('asideRelayAppearance', JSON.stringify({ liquidGlass: true })));
  }
});

test('read a completed reply, start a draft, and open the drawer', async ({ page, mockAside }) => {
  seed(mockAside);
  await page.goto('/c/' + SESSION_A);
  await expect(page.getByRole('heading', { name: 'My pick is River Trail' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  await shoot(page, 'chat');
  await page.getByRole('textbox', { name: 'Message' }).fill('Could we start closer to 10?');
  await page.getByRole('button', { name: 'Open conversations' }).tap();
  await expect(page.getByRole('complementary', { name: 'Conversations' }).getByText('Film scene notes')).toBeVisible();
  await shoot(page, 'drawer');
});

test('read while an agent works and inspect agent details', async ({ page, mockAside }) => {
  seed(mockAside, { working: true });
  await page.addInitScript(() => localStorage.setItem('asideTheme', 'dark'));
  await page.goto('/c/' + SESSION_A);
  const agents = page.getByRole('button', { name: /Open agents/ });
  await expect(agents).toBeVisible();
  await expect(page.getByText(runningPrompt, { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message' }).fill('Also check whether dogs are allowed.');
  await expect(page.getByRole('button', { name: 'Queue message' })).toBeEnabled();
  await shoot(page, 'working');
  await agents.tap();
  await expect(page.getByRole('dialog', { name: 'Agents' })).toContainText('Verify parking and hours');
  await shoot(page, 'agents');
});

test('review a one-time approval', async ({ page, mockAside }) => {
  seed(mockAside);
  mockAside.workspace = {
    status: 'suspended',
    suspension: {
      kind: 'permission-approval', toolCallId: 'ux-permission',
      request: { message: 'Read the park’s latest trail notice in the browser?', source: { taskId: 'ux-agent-active01' } },
    },
  };
  await page.goto('/c/' + SESSION_A);
  await page.getByRole('button', { name: /Approval needed/ }).tap();
  const dialog = page.getByRole('dialog', { name: 'Approval needed' });
  await expect(dialog.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Deny', exact: true })).toBeVisible();
  await shoot(page, 'approval');
});

test('observe the browser in chat and control the selected tab', async ({ page, mockAside }) => {
  seed(mockAside, { browser: true });
  await parkPreview(page);
  const control = /\/api\/native\/browser\/tabs\/[^/]+\/control(?:\?|$)/;
  await page.route(control, route => route.fulfill({ status: 200, json: { ok: true } }));
  await page.goto('/c/' + SESSION_A);
  const floating = page.getByRole('region', { name: 'Browser preview' });
  await expect(floating).toBeVisible();
  await expect(page.getByRole('heading', { name: 'My pick is River Trail' })).toBeVisible();
  await shoot(page, 'chat-browser');
  await page.getByRole('button', { name: 'Open browser preview: ' + titles.browser }).tap();
  const browser = page.getByRole('dialog', { name: 'Browser', exact: true });
  const surface = browser.getByRole('button', { name: 'Control browser page', exact: true });
  await expect(surface).toBeVisible();
  await expect(surface.locator('img')).toBeVisible();
  await shoot(page, 'browser');
  await browser.getByRole('button', { name: 'Expand browser view', exact: true }).tap();
  const fullscreen = page.getByRole('dialog', { name: 'Browser preview', exact: true });
  await expect(fullscreen.getByRole('button', { name: 'Control browser page' })).toBeVisible();
  const pressed = page.waitForRequest(request => control.test(request.url()) && request.method() === 'POST');
  await fullscreen.getByRole('button', { name: 'Control browser page' }).tap();
  expect((await pressed).postDataJSON().action).toBe('click');
  await shoot(page, 'browser-fullscreen');
});
