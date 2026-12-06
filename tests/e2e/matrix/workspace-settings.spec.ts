import type { Locator, Page, Route } from '@playwright/test';
import { expect, SESSION_A, test } from '../fixture';

const BASE = '/api/native/workspace';
const overview = 'Workspace & preferences';
const fixtures = [
  {
    key: 'projects', slug: 'projects', title: 'Projects', emptyLabel: 'No projects',
    make: (name: string) => [{ id: 'matrix-project', name, workspacePath: '/tmp/matrix', sessionId: SESSION_A }],
  },
  {
    key: 'routines', slug: 'routines', title: 'Routines', emptyLabel: 'No routines',
    make: (name: string) => [{ id: 'matrix-routine', name, prompt: 'Summarize the test fixture.', status: 'paused', rrule: 'FREQ=DAILY' }],
  },
  {
    key: 'memories', slug: 'memories', title: 'Memory', emptyLabel: 'No saved memories',
    make: (name: string) => ({ files: [{ name, path: 'memory/matrix.md' }], preferences: { enabled: true } }),
  },
  {
    key: 'contextAwareness', slug: 'context-awareness', title: 'Context awareness', emptyLabel: 'No capture history',
    make: () => ({ settings: { enabled: true }, status: { state: 'active' } }),
    history: true,
  },
  {
    key: 'skills', slug: 'skills', title: 'Skills', emptyLabel: 'No skills',
    make: (name: string) => [{ name, path: 'user/matrix', enabled: true, group: 'user' }],
  },
  {
    key: 'connections', slug: 'connections', title: 'Plugins & MCP', emptyLabel: 'No connections',
    make: (name: string) => ({ servers: [{ name, command: 'test-mcp', transport: 'stdio', status: 'connected' }] }),
  },
  {
    key: 'providers', slug: 'providers', title: 'AI providers', emptyLabel: 'No providers',
    make: (name: string) => ({ connectedProviders: [{ providerId: 'matrix', name, type: 'api_key', state: 'connected' }] }),
  },
  {
    key: 'account', slug: 'account', title: 'Account & devices', emptyLabel: 'No devices',
    make: (name: string) => ({ profile: { name: 'Mina Matrix', email: 'matrix@example.test' }, devices: [{ id: 'matrix-device', deviceName: name, isCurrent: true }] }),
  },
  {
    key: 'preferences', slug: 'preferences', title: 'Native preferences', emptyLabel: '',
    make: (name: string) => ({ followUpBehavior: 'queue', timezone: name, sidebarRecentChatLimit: 5 }),
  },
] as const;

type Section = typeof fixtures[number];
type MatrixOptions = {
  cached?: string;
  current?: string;
  absent?: boolean;
  empty?: boolean;
  omitted?: boolean;
  endpoint?: (route: Route) => Promise<void>;
  extraCapabilities?: Record<string, boolean>;
  extras?: Record<string, (route: Route) => Promise<void>>;
};

function gate() {
  let release = () => {};
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { release, waiting };
}

function reply(route: Route, json: unknown, status = 200) {
  return route.fulfill({ status, json });
}

function sectionDialog(page: Page, name: string) {
  return page.getByRole('dialog', { name, exact: true });
}

async function loadOverview(page: Page) {
  await page.goto('/workspace');
  const dialog = sectionDialog(page, overview);
  await expect(dialog).toBeVisible();
  return dialog;
}

async function selectSection(page: Page, section: Section) {
  await sectionDialog(page, overview).getByRole('button', { name: new RegExp('^' + section.title.replace('&', '\\&')) }).click();
  const dialog = sectionDialog(page, section.title);
  await expect(dialog).toBeVisible();
  return dialog;
}

function seen(dialog: Locator, section: Section, text: string) {
  return section.key === 'preferences'
    ? expect(dialog.getByLabel('Timezone')).toHaveValue(text)
    : expect(dialog.getByRole('heading', { name: text, exact: true })).toBeVisible();
}

function absent(dialog: Locator, section: Section, text: string) {
  return section.key === 'preferences'
    ? expect(dialog.getByLabel('Timezone')).not.toHaveValue(text)
    : expect(dialog.getByRole('heading', { name: text, exact: true })).toHaveCount(0);
}

function sample(section: Section, label: string, empty = false): unknown {
  if (section.key === 'contextAwareness') return section.make();
  if (section.key === 'memories' && empty) return { files: [] };
  if (section.key === 'connections' && empty) return { servers: [] };
  if (section.key === 'providers' && empty) return { connectedProviders: [], availableModels: [] };
  if (section.key === 'account' && empty) return { profile: { name: 'Mina Matrix' }, devices: [] };
  if (section.key === 'preferences' && empty) return {};
  if (empty) return [];
  return section.make(label);
}

async function installWorkspace(page: Page, section: Section, opts: MatrixOptions = {}) {
  const alternate = section.key === 'projects' ? fixtures[1] : fixtures[0];
  const label = opts.current ?? 'Workspace Matrix Record';
  const otherLabel = 'Independent section record';
  const calls: string[] = [];
  let preferenceObservers = 0;
  const endpoint = section.key === 'contextAwareness' ? 'context-awareness/history' : section.slug;
  const current = opts.empty ? sample(section, label, true) : sample(section, label);
  const map: Record<string, unknown> = { [alternate.key]: alternate.make(otherLabel) };
  if (!opts.omitted) {
    map[section.key] = section.key === 'contextAwareness'
      ? { ...section.make(), history: opts.empty ? [] : [{ id: 'cached-capture', name: opts.cached ?? label }] }
      : sample(section, opts.cached ?? label, opts.empty);
  }
  await page.route('**/api/native/workspace**', route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    // The composer and sidebar load preferences independently on application startup.
    if (section.key === 'preferences' && path === BASE + '/preferences' && method === 'GET' && preferenceObservers++ < 2) {
      return reply(route, section.make('Observer timezone'));
    }
    calls.push(method + ' ' + path);
    if (opts.extras?.[method + ' ' + path]) return opts.extras[method + ' ' + path](route);
    if (path === BASE) return reply(route, {
      available: true,
      capabilities: { [section.key]: !opts.absent, [alternate.key]: true, ...opts.extraCapabilities },
      sections: map,
    });
    if (path === BASE + '/' + endpoint && method === 'GET') {
      if (opts.endpoint) return opts.endpoint(route);
      return reply(route, section.key === 'contextAwareness'
        ? opts.empty ? [] : [{ id: 'fresh-capture', name: label }]
        : current);
    }
    if (path === BASE + '/' + alternate.slug && method === 'GET') return reply(route, alternate.make(otherLabel));
    if (path === BASE + '/context-awareness' && method === 'GET') return reply(route, sample(section, label));
    return route.fallback();
  });
  return { alternate, calls, endpoint, current, otherLabel };
}

type Mode = 'normal' | 'network retry' | 'refresh changed snapshot' | 'stale during read' | 'empty inventory' | 'unsupported capability' | 'leave during failed read' | 'reopen after change' | 'no overview data';
const modes: readonly Mode[] = ['normal', 'network retry', 'refresh changed snapshot', 'stale during read', 'empty inventory', 'unsupported capability', 'leave during failed read', 'reopen after change', 'no overview data'];
let scenario = 1;
function caseId() { return 'W' + String(scenario++).padStart(3, '0'); }

for (const section of fixtures) {
  for (const mode of modes) {
    test(caseId() + ' Workspace ' + section.title + ' · ' + mode, async ({ page, mockAside }) => {
      const current = 'Latest workspace record';
      const previous = 'Previous workspace record';
      const pending = gate();
      let requests = 0;
      const currentValue = (name: string) => section.key === 'contextAwareness'
        ? [{ id: 'capture-record', name }] : sample(section, name);
      mockAside.allowConsoleError(/status of 503|AbortError|Request was cancelled/i);
      const api = await installWorkspace(page, section, {
        current,
        cached: mode === 'refresh changed snapshot' || mode === 'stale during read' || mode === 'leave during failed read' ? previous : current,
        empty: mode === 'empty inventory',
        absent: mode === 'unsupported capability',
        omitted: mode === 'no overview data',
        endpoint: async route => {
          requests += 1;
          const first = requests === 1;
          if (first && (mode === 'stale during read' || mode === 'leave during failed read')) await pending.waiting;
          if (first && (mode === 'network retry' || mode === 'leave during failed read')) {
            return reply(route, { detail: 'Workspace data temporarily unavailable' }, 503);
          }
          if (mode === 'empty inventory') return reply(route, section.key === 'contextAwareness' ? [] : sample(section, current, true));
          if (mode === 'reopen after change' && !first) return reply(route, currentValue(previous));
          return reply(route, currentValue(current));
        },
      });
      const home = await loadOverview(page);

      if (mode === 'unsupported capability') {
        await expect(home.getByRole('button', { name: new RegExp('^' + api.alternate.title) })).toBeVisible();
        await expect(home.getByRole('button', { name: new RegExp('^' + section.title) })).toHaveCount(0);
        expect(api.calls).not.toContain('GET ' + BASE + '/' + api.endpoint);
        return;
      }

      const dialog = await selectSection(page, section);
      try {
        if (mode === 'network retry') {
          await expect(dialog.getByText('Could not load this section', { exact: true })).toBeVisible();
          await dialog.getByRole('button', { name: 'Try again' }).click();
          await seen(dialog, section, current);
          await expect(dialog.getByText('Could not load this section', { exact: true })).toHaveCount(0);
          expect(requests).toBe(2);
          return;
        }
        if (mode === 'stale during read' || mode === 'leave during failed read') {
          await seen(dialog, section, previous);
          await expect.poll(() => requests).toBe(1);
          if (mode === 'leave during failed read') {
            await dialog.getByRole('button', { name: 'Back to workspace' }).click();
            const other = await selectSection(page, api.alternate);
            pending.release();
            await seen(other, api.alternate, api.otherLabel);
            await expect(other.getByText('Could not load this section', { exact: true })).toHaveCount(0);
            return;
          }
          pending.release();
        }
        if (mode === 'empty inventory') {
          await expect.poll(() => requests).toBeGreaterThan(0);
          if (section.key === 'preferences') {
            await expect(dialog.getByLabel('Follow-up behavior')).toHaveValue('queue');
            await expect(dialog.getByRole('button', { name: 'Save preferences' })).toBeDisabled();
          } else {
            await expect(dialog.getByText(section.emptyLabel, { exact: true })).toBeVisible();
          }
          await absent(dialog, section, current);
          return;
        }
        await seen(dialog, section, current);
        await expect.poll(() => requests).toBeGreaterThan(0);
        if (mode === 'refresh changed snapshot' || mode === 'stale during read') await absent(dialog, section, previous);
        if (mode === 'reopen after change') {
          await dialog.getByRole('button', { name: 'Back to workspace' }).click();
          const reopened = await selectSection(page, section);
          await seen(reopened, section, previous);
          await absent(reopened, section, current);
          expect(requests).toBe(2);
        }
        await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeEnabled();
      } finally {
        pending.release();
      }
    });
  }
}

const project = fixtures[0], routines = fixtures[1], memories = fixtures[2], context = fixtures[3], skills = fixtures[4], connections = fixtures[5], providers = fixtures[6], account = fixtures[7], preferences = fixtures[8];
const card = (dialog: Locator) => dialog.getByRole('article').filter({ hasText: 'Workspace Matrix Record' });
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });

test(caseId() + ' Workspace project create validates the required folder and submits the selected directory', async ({ page }) => {
  const writes: unknown[] = [];
  await installWorkspace(page, project, { extras: {
    ['POST ' + BASE + '/projects']: route => {
      writes.push(route.request().postDataJSON());
      return reply(route, { id: 'new-project' });
    },
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, project);
  await button(dialog, 'New project').click();
  const form = sectionDialog(page, 'New project');
  await form.getByLabel('Name').fill('Test project');
  await button(form, 'Create project').click();
  await expect(form).toBeVisible();
  expect(writes).toHaveLength(0);
  await form.getByLabel('Working directory').fill('/tmp/Working Folder');
  await button(form, 'Create project').click();
  await expect(form).toBeHidden();
  expect(writes).toEqual([{ name: 'Test project', workspacePath: '/tmp/Working Folder' }]);
});

test(caseId() + ' Workspace project instructions failure preserves the edited instructions for retry', async ({ page, mockAside }) => {
  mockAside.allowConsoleError(/503/);
  const path = BASE + '/projects/matrix-project/instructions';
  const writes: unknown[] = [];
  await installWorkspace(page, project, { extraCapabilities: { projectInstructions: true }, extras: {
    ['GET ' + path]: route => reply(route, { content: '# Previous instructions' }),
    ['PATCH ' + path]: route => {
      writes.push(route.request().postDataJSON());
      return writes.length === 1 ? reply(route, { detail: 'Temporarily offline' }, 503) : reply(route, {});
    },
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, project);
  await button(card(dialog), 'Instructions').click();
  const form = sectionDialog(page, 'Workspace Matrix Record instructions');
  await form.getByLabel('Instructions').fill('# Use tests\n\nKeep evidence.');
  await button(form, 'Save instructions').click();
  await expect(page.getByText('The change could not be saved.', { exact: true })).toBeVisible();
  await expect(form.getByLabel('Instructions')).toHaveValue('# Use tests\n\nKeep evidence.');
  await button(form, 'Save instructions').click();
  await expect(form).toBeHidden();
  expect(writes).toEqual(Array.from({ length: 2 }, () => ({ content: '# Use tests\n\nKeep evidence.' })));
});

test(caseId() + ' Workspace project without an instructions capability exposes project navigation only', async ({ page }) => {
  await installWorkspace(page, project);
  await loadOverview(page);
  const dialog = await selectSection(page, project);
  await expect(button(card(dialog), 'Instructions')).toHaveCount(0);
  await button(card(dialog), 'Open chat').click();
  await expect(page).toHaveURL(new RegExp('/c/' + SESSION_A + '$'));
  await expect(dialog).toBeHidden();
});

for (const history of [[], [{ id: 'run-done', name: 'Morning run', status: 'complete' }]] as const) {
  test(caseId() + ' Workspace routine history · ' + (history.length ? 'completed entry' : 'empty'), async ({ page }) => {
    await installWorkspace(page, routines, { extras: {
      ['GET ' + BASE + '/routines/matrix-routine/history']: route => reply(route, history),
    } });
    await loadOverview(page);
    const dialog = await selectSection(page, routines);
    await button(card(dialog), 'History').click();
    await expect(card(dialog).getByText(history.length ? 'Morning run' : 'No runs yet.', { exact: true })).toBeVisible();
    await expect(button(card(dialog), 'Resume')).toBeEnabled();
  });
}

test(caseId() + ' Workspace routine delete can be dismissed without a DELETE', async ({ page }) => {
  const api = await installWorkspace(page, routines);
  await loadOverview(page);
  const dialog = await selectSection(page, routines);
  await button(card(dialog), 'Delete').click();
  const form = sectionDialog(page, 'Delete routine?');
  await button(form, 'Close').click();
  await expect(form).toBeHidden();
  await expect(card(dialog)).toBeVisible();
  expect(api.calls.filter(call => call.startsWith('DELETE'))).toEqual([]);
});

test(caseId() + ' Workspace memory retention includes all current controls in a simulated save', async ({ page }) => {
  const writes: unknown[] = [];
  await installWorkspace(page, memories, { extras: {
    ['PATCH ' + BASE + '/memories/preferences']: route => {
      writes.push(route.request().postDataJSON());
      return reply(route, {});
    },
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, memories);
  await button(dialog, 'Retention').click();
  const form = sectionDialog(page, 'Memory preferences');
  await form.getByLabel(/retention days/i).fill('42');
  await form.getByRole('button', { name: /Save/ }).click();
  await expect(form).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({ enabled: true, episodicRetentionDays: 42 })]);
});

test(caseId() + ' Workspace context controls restore the previous value after a failed save', async ({ page, mockAside }) => {
  mockAside.allowConsoleError(/503/);
  await installWorkspace(page, context, { extras: {
    ['PATCH ' + BASE + '/context-awareness']: route => reply(route, { detail: 'Test service offline' }, 503),
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, context);
  const toggle = dialog.getByRole('switch', { name: 'Capture typed text', exact: true });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(page.getByText('The change could not be saved.', { exact: true })).toBeVisible();
  await expect(toggle).not.toBeChecked();
});

test(caseId() + ' Workspace exclusions trim separate app and domain lines before saving', async ({ page }) => {
  const writes: unknown[] = [];
  await installWorkspace(page, context, { extras: {
    ['PATCH ' + BASE + '/context-awareness']: route => {
      writes.push(route.request().postDataJSON());
      return reply(route, {});
    },
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, context);
  await button(dialog, 'Edit exclusions').click();
  const form = sectionDialog(page, 'Excluded apps and sites');
  await form.getByLabel('Exclusions').fill('  app:com.example.Test  \n\n site:example.test  ');
  await button(form, 'Save exclusions').click();
  await expect(form).toBeHidden();
  expect(writes).toEqual([{ rules: [
    { scope: 'app', bundleId: 'com.example.Test', behavior: 'do_not_observe' },
    { scope: 'url', urlDomain: 'example.test', behavior: 'do_not_observe' },
  ] }]);
});

test(caseId() + ' Workspace skill import can be closed without uploading a folder', async ({ page }) => {
  const api = await installWorkspace(page, skills);
  await loadOverview(page);
  const dialog = await selectSection(page, skills);
  await button(dialog, 'Import').click();
  const form = sectionDialog(page, 'Import skill');
  await expect(form.getByLabel('Source folder')).toBeVisible();
  await button(form, 'Close').click();
  await expect(form).toBeHidden();
  expect(api.calls.filter(call => call.startsWith('POST'))).toEqual([]);
});

test(caseId() + ' Workspace skill catalog is omitted when the connected version has no catalog', async ({ page }) => {
  const api = await installWorkspace(page, skills);
  await loadOverview(page);
  const dialog = await selectSection(page, skills);
  await expect(card(dialog)).toBeVisible();
  await expect(dialog.getByText('Local catalog', { exact: true })).toHaveCount(0);
  expect(api.calls).not.toContain('GET ' + BASE + '/skills/catalog');
});

test(caseId() + ' Workspace skill catalog keeps installed skills distinct from built-in entries', async ({ page }) => {
  await installWorkspace(page, skills, { extraCapabilities: { skillCatalog: true }, extras: {
    ['GET ' + BASE + '/skills/catalog']: route => reply(route, { groups: { builtin: [{ name: 'Built-in fixture', path: 'builtin/fixture' }] } }),
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, skills);
  await expect(dialog.getByText('Built-in fixture', { exact: true })).toBeVisible();
  await expect(card(dialog).getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
});

test(caseId() + ' Workspace connection test addresses only the selected server', async ({ page }) => {
  const called: string[] = [];
  await installWorkspace(page, connections, { extras: {
    ['POST ' + BASE + '/connections/Workspace%20Matrix%20Record/test']: route => {
      called.push(route.request().method());
      return reply(route, { connected: true });
    },
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, connections);
  await button(card(dialog), 'Test').click();
  await expect(page.getByText('Connection test finished.', { exact: true })).toBeVisible();
  expect(called).toEqual(['POST']);
});

test(caseId() + ' Workspace tool decision rolls back to Ask after the connection loses the write', async ({ page, mockAside }) => {
  mockAside.allowConsoleError(/503/);
  const path = BASE + '/connections/tools/permissions';
  await installWorkspace(page, connections, { extraCapabilities: { toolPermissions: true }, extras: {
    ['GET ' + path]: route => reply(route, { rules: { ask: [{ type: 'tool', tool: 'Read test data' }] }, tools: [{ name: 'Read test data' }] }),
    ['PATCH ' + path]: route => { expect(route.request().postDataJSON()).toEqual({ tool: 'Read test data', policy: 'deny' }); return reply(route, {}, 503); },
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, connections);
  const policy = dialog.getByLabel('Read test data permission');
  await expect(policy).toHaveValue('ask');
  await policy.selectOption('deny');
  await expect(policy).toHaveValue('ask');
  await expect(page.getByText('The change could not be saved.', { exact: true })).toBeVisible();
});

test(caseId() + ' Workspace provider credential field is masked and starts empty', async ({ page }) => {
  await installWorkspace(page, providers);
  await loadOverview(page);
  const dialog = await selectSection(page, providers);
  await button(card(dialog), 'Credential').click();
  const form = sectionDialog(page, 'Update matrix credential');
  await expect(form.getByLabel('API key')).toHaveAttribute('type', 'password');
  await expect(form.getByLabel('API key')).toHaveValue('');
});

test(caseId() + ' Workspace add provider requires credential form fields before submission', async ({ page }) => {
  const api = await installWorkspace(page, providers);
  await loadOverview(page);
  const dialog = await selectSection(page, providers);
  await button(dialog, 'Custom provider').click();
  const form = sectionDialog(page, 'Add custom provider');
  await form.getByLabel('Provider ID').fill('test-custom');
  await button(form, 'Add provider').click();
  await expect(form).toBeVisible();
  expect(api.calls.filter(call => call.startsWith('POST'))).toEqual([]);
});

test(caseId() + ' Workspace current device cannot sign itself out from the device list', async ({ page }) => {
  await installWorkspace(page, account);
  await loadOverview(page);
  const dialog = await selectSection(page, account);
  await expect(card(dialog).getByText('This device', { exact: true })).toBeVisible();
  await expect(button(card(dialog), 'Sign out')).toHaveCount(0);
});

test(caseId() + ' Workspace editing display name sends only that field and leaves the device listed', async ({ page }) => {
  const writes: unknown[] = [];
  await installWorkspace(page, account, { extras: {
    ['PATCH ' + BASE + '/account/profile']: route => {
      writes.push(route.request().postDataJSON());
      return reply(route, {});
    },
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, account);
  await button(dialog, 'Edit profile').click();
  const form = sectionDialog(page, 'Edit profile');
  await expect(form.getByLabel('Display name')).toHaveValue('Mina Matrix');
  await form.getByLabel('Display name').fill('Mina Updated');
  await button(form, 'Save profile').click();
  await expect(form).toBeHidden();
  await expect(card(dialog)).toBeVisible();
  expect(writes).toEqual([{ name: 'Mina Updated' }]);
});

test(caseId() + ' Workspace native preferences refresh untouched fields without throwing away a local edit', async ({ page }) => {
  const pending = gate();
  const api = await installWorkspace(page, preferences, { endpoint: async route => {
    await pending.waiting;
    return reply(route, { ...preferences.make('Workspace Matrix Record'), sidebarRecentChatLimit: 10 });
  } });
  await loadOverview(page);
  const dialog = await selectSection(page, preferences);
  const input = dialog.getByLabel('Timezone');
  const save = button(dialog, 'Save preferences');
  try {
    await expect(save).toBeDisabled();
    await expect(dialog.getByLabel('Recent chats in sidebar')).toHaveValue('5');
    await input.fill('America/Chicago');
    await expect(save).toBeEnabled();
    pending.release();
    await expect(dialog.getByLabel('Recent chats in sidebar')).toHaveValue('10');
    await expect(input).toHaveValue('America/Chicago');
    await expect(save).toBeEnabled();
    await input.fill('Workspace Matrix Record');
    await expect(save).toBeDisabled();
    expect(api.calls.filter(call => call.startsWith('PATCH'))).toEqual([]);
  } finally { pending.release(); }
});
