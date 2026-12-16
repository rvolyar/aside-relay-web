import type { Locator, Page } from '@playwright/test';
import { expect, SESSION_A, type MockAside, test } from '../fixture';

type Session = MockAside['sessions'][number];
type Group = { id: string; name: string };
const SESSION_B = 'sessionbravo02';
const PROJECTS = [
  { id: 'matrix-project-a', name: 'Studio' },
  { id: 'matrix-project-b', name: 'Fieldwork' },
] as const;
const STATUS_CHOICES = [
  { id: 'idle', name: 'Completed' },
  { id: 'running', name: 'Running' },
  { id: 'suspended', name: 'Needs attention' },
  { id: 'interrupted', name: 'Interrupted' },
  { id: 'errored', name: 'Failed' },
] as const;

test.describe.configure({ mode: 'parallel' });
test.use({ reducedMotion: 'reduce' });

test.beforeEach(async ({ page, mockAside }) => {
  // The real legacy listing excludes archived chats. The native listing exposes them separately.
  await page.route(url => url.pathname === '/api/sessions', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const query = new URL(route.request().url()).searchParams.get('q')?.toLowerCase().trim();
    const items = mockAside.sessions.filter(item => !item.archived && (!query || item.title.toLowerCase().includes(query)));
    return route.fulfill({ json: { items, total: items.length, matched: items.length } });
  });
});

function label(number: number, summary: string) {
  return `LIB-${String(number).padStart(3, '0')} ${summary}`;
}

function record(id: string, title: string, changes: Partial<Session> = {}): Session {
  const mtime = changes.mtime ?? 1_800_000_000;
  return {
    id, title, mtime, updatedAt: new Date(mtime * 1000).toISOString(),
    bytes: 120, hasLog: true, preview: title, lastPrompt: title,
    status: 'idle', unread: false, isPinned: false, pinned: false, ...changes,
  };
}

function storeSessions(mock: MockAside, sessions: Session[]) {
  mock.sessions.splice(0, mock.sessions.length, ...sessions);
  for (const session of sessions) {
    if (mock.messages.has(session.id)) continue;
    mock.messages.set(session.id, [{
      seq: 0, ts: 1_800_000_000_000, role: 'assistant',
      blocks: [{ type: 'text', text: `Stored reply for ${session.id}.` }],
    }]);
  }
}

async function projectList(page: Page, projects: readonly Group[]) {
  await page.route('**/api/native/projects', route => route.fulfill({ json: { items: projects } }));
}

async function enter(page: Page, id = SESSION_A) {
  await page.goto(`/c/${id}`);
  await expect(page.getByRole('article', { name: 'Response' }).last()).toBeVisible();
}

async function conversations(page: Page) {
  const drawer = page.getByRole('button', { name: 'Open conversations', exact: true });
  if (await drawer.isVisible()) await drawer.click();
  const sidebar = page.getByRole('complementary', { name: 'Conversations', exact: true });
  await expect(sidebar).toBeVisible();
  return sidebar;
}

function row(sidebar: Locator, id: string) {
  return sidebar.locator(`button[data-session-id="${id}"]`);
}

async function expectRows(sidebar: Locator, ids: string[]) {
  const rows = sidebar.locator('button[data-session-id]');
  await expect.poll(() => rows.evaluateAll(elements => elements.map(el => el.getAttribute('data-session-id')))).toEqual(ids);
}

async function expanded(sidebar: Locator) {
  await sidebar.getByRole('button', { name: 'Show all', exact: true }).click();
}

async function applyChoices(page: Page, sidebar: Locator, menu: 'project' | 'status', names: readonly string[]) {
  if (!names.length) return;
  const trigger = sidebar.getByRole('button', { name: `Filter by ${menu}`, exact: true });
  await trigger.click();
  const choices = page.getByRole('menu', { name: menu === 'project' ? 'Projects' : 'Statuses' });
  for (const name of names) {
    const item = choices.getByRole('menuitemcheckbox', { name, exact: true });
    await item.click();
    await expect(item).toHaveAttribute('aria-checked', 'true');
  }
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
}

function nativeCalls(mock: MockAside) {
  return mock.calls.flatMap(({ method, path }) => {
    const url = new URL(path, 'http://test.local');
    return method === 'GET' && url.pathname === '/api/native/sessions' ? [url.searchParams] : [];
  });
}

const ROSTERS = [
  { name: 'unassigned only', groups: [], assignments: '............', pinned: [10], unread: [] },
  { name: 'known and unassigned', groups: [PROJECTS[0]], assignments: 'aaa....a....', pinned: [10], unread: [10] },
  { name: 'a stale project ID', groups: [PROJECTS[0]], assignments: 'amm..m.....m', pinned: [9], unread: [] },
  { name: 'two projects and mixed unread pins', groups: PROJECTS, assignments: 'ab...baa..ba', pinned: [8, 9], unread: [8] },
  { name: 'empty named project with two quiet pins', groups: [PROJECTS[1]], assignments: '............', pinned: [9, 10], unread: [] },
] as const;

const LIMITS = [
  { value: 1, visible: 1 }, { value: 3, visible: 3 }, { value: 6, visible: 6 },
  { value: '7', visible: 7 }, { value: 0, visible: 10 },
] as const;

test.describe('library recent rows', () => {
  let scenario = 1;
  for (const roster of ROSTERS) for (const limit of LIMITS) for (const showPinned of [true, false]) {
    test(label(scenario++, `recent list with limit ${JSON.stringify(limit.value)}, ${roster.name}, pins ${showPinned ? 'shown' : 'hidden'}`), async ({ page, mockAside }) => {
      const sessions = Array.from(roster.assignments, (assignment, index) => {
        const isPinned = (roster.pinned as readonly number[]).includes(index);
        const projectId = assignment === 'a' ? PROJECTS[0].id : assignment === 'b' ? PROJECTS[1].id : assignment === 'm' ? 'matrix-missing' : undefined;
        return record(`matrixrecent${String(index).padStart(3, '0')}`, `Recent ${index}`, {
          isPinned, pinned: isPinned, unread: (roster.unread as readonly number[]).includes(index),
          archived: index === 11, projectId, mtime: 1_800_000_000 - index,
        });
      });
      storeSessions(mockAside, sessions);
      mockAside.preferences.sidebarRecentChatLimit = limit.value;
      await projectList(page, roster.groups);
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, 1020) });
      await page.addInitScript(visible => localStorage.setItem('aside-relay:show-pinned', visible ? '1' : '0'), showPinned);
      await enter(page, sessions[0].id);
      const sidebar = await conversations(page);
      const active = sessions.filter(item => !item.archived);
      const limited = active.filter(item => !item.isPinned).slice(0, limit.visible);
      const pins = active.filter(item => item.isPinned && (showPinned || item.unread));
      const grouped = [...pins, ...limited];
      const bucketIds = [...roster.groups.map(project => project.id), 'matrix-missing', undefined];
      await expectRows(sidebar, bucketIds.flatMap(id => grouped.filter(item => item.projectId === id).map(item => item.id)));
      const headings = sidebar.getByRole('heading');
      const expectedHeadings = bucketIds.flatMap(id => {
        if (!grouped.some(item => item.projectId === id)) return [];
        if (id === undefined && grouped.every(item => !item.projectId) && !roster.groups.length) return [];
        return [roster.groups.find(project => project.id === id)?.name ?? (id === undefined ? 'No project' : 'Project unavailable')];
      });
      await expect(headings).toHaveText(expectedHeadings);
      await expect(row(sidebar, sessions[11].id)).toHaveCount(0);
    });
  }
});

const SEARCH_TERMS = [
  { name: 'mixed case', query: 'aLPhA', title: 'Alpha' },
  { name: 'trimmed padding', query: '   comet lens   ', title: 'comet lens' },
  { name: 'ampersand and plus', query: 'C++ & media', title: 'C++ & media' },
  { name: 'URL delimiters', query: '#clip?/v=1', title: '#clip?/v=1' },
  { name: 'accent', query: 'CAFÉ', title: 'café' },
  { name: 'Hangul', query: '사진 편집', title: '사진 편집' },
  { name: 'right-to-left', query: 'بحث جديد', title: 'بحث جديد' },
  { name: 'emoji cluster', query: '👩🏽‍💻', title: '👩🏽‍💻' },
  { name: 'quoted phrase', query: '"Blue hour"', title: '"Blue hour"' },
  { name: 'no match', query: 'nonexistent', title: '', empty: true },
] as const;
const SEARCH_SCOPES = ['recent', 'all', 'archive', 'project', 'status'] as const;

test.describe('library search', () => {
  let scenario = 51;
  for (const term of SEARCH_TERMS) for (const scope of SEARCH_SCOPES) {
    test(label(scenario++, `find ${term.name} from ${scope}`), async ({ page, mockAside }) => {
      if ('empty' in term) mockAside.preferences.sidebarRecentChatLimit = 1;
      const A = PROJECTS[0].id;
      const B = PROJECTS[1].id;
      const entries = [
        record(SESSION_A, 'Untitled scratchpad'),
        record('matrixsearchlive', `Live ${term.title} notes`, { projectId: A, mtime: 1_800_000_004 }),
        record('matrixsearchwork', `Active ${term.title} notes`, { projectId: A, status: 'running', mtime: 1_800_000_003 }),
        record('matrixsearchshadow', `Draft ${term.title} notes`, { projectId: B, status: 'running', mtime: 1_800_000_002 }),
        record('matrixsearcharchive', `Archive ${term.title} notes`, { archived: true, projectId: B, mtime: 1_800_000_001 }),
      ];
      storeSessions(mockAside, entries);
      await projectList(page, PROJECTS);
      await enter(page);
      const sidebar = await conversations(page);
      if (scope !== 'recent') await expanded(sidebar);
      if (scope === 'archive') await sidebar.getByRole('button', { name: 'Archive', exact: true }).click();
      if (scope === 'project') await applyChoices(page, sidebar, 'project', ['Studio']);
      if (scope === 'status') await applyChoices(page, sidebar, 'status', ['Running']);
      const search = sidebar.getByRole('textbox', { name: 'Search conversations' });
      await search.fill(term.query);
      await expect.poll(() => nativeCalls(mockAside).some(params =>
        params.get('q') === term.query.trim()
        && params.get('archived') === (scope === 'recent' ? 'include' : scope === 'archive' ? 'only' : 'exclude')
        && (scope !== 'project' || params.get('projectId') === A)
        && (scope !== 'status' || params.get('status') === 'running'))).toBe(true);
      if ('empty' in term) {
        await expect(sidebar.getByText('No matching conversations', { exact: true })).toBeVisible();
        await expectRows(sidebar, []);
      } else {
        const expected = scope === 'recent' ? [1, 2, 3, 4] : scope === 'archive' ? [4] : scope === 'project' ? [1, 2] : scope === 'status' ? [2, 3] : [1, 2, 3];
        await expectRows(sidebar, expected.map(index => entries[index].id));
        for (const index of expected) await expect(row(sidebar, entries[index].id)).toHaveText(entries[index].title);
      }
      await sidebar.getByRole('button', { name: 'Clear search' }).click();
      await expect(search).toHaveValue('');
      const selected = await page.evaluate(() => localStorage.getItem('lastSession'));
      expect(selected).toBe(SESSION_A);
    });
  }
});

const PROJECT_FILTERS = [
  { name: 'all projects', choices: [], ids: [PROJECTS[0].id, PROJECTS[1].id, null] },
  { name: 'unassigned', choices: ['No project'], ids: [null] },
  { name: 'Studio', choices: ['Studio'], ids: [PROJECTS[0].id] },
  { name: 'both named projects', choices: ['Studio', 'Fieldwork'], ids: [PROJECTS[0].id, PROJECTS[1].id] },
  { name: 'Fieldwork and unassigned', choices: ['Fieldwork', 'No project'], ids: [PROJECTS[1].id, null] },
] as const;

test.describe('library project and status filters', () => {
  let scenario = 101;
  for (const group of PROJECT_FILTERS) for (const status of STATUS_CHOICES) for (const archived of [false, true]) {
    test(label(scenario++, `filter ${archived ? 'archived' : 'active'} ${status.name.toLowerCase()} chats in ${group.name}`), async ({ page, mockAside }) => {
      const differentStatus = status.id === 'idle' ? 'running' : 'idle';
      const entries = [record(SESSION_A, 'Landing chat', { status: differentStatus, projectId: null })];
      const featured = new Map<string | null, Session>();
      for (const [index, id] of [PROJECTS[0].id, PROJECTS[1].id, null].entries()) {
        const properties = { projectId: id, status: status.id, mtime: 1_800_000_005 - index };
        const match = record(`matrixfilmatch${index}`, `Matching conversation ${index}`, { ...properties, archived });
        entries.push(match);
        entries.push(record(`matrixfilother${index}`, `Different archive scope ${index}`, { ...properties, archived: !archived }));
        entries.push(record(`matrixfildiff${index}`, `Different status ${index}`, { ...properties, archived, status: differentStatus }));
        featured.set(id, match);
      }
      storeSessions(mockAside, entries);
      await projectList(page, PROJECTS);
      mockAside.preferences.sidebarRecentChatLimit = 1;
      await enter(page);
      const sidebar = await conversations(page);
      await expanded(sidebar);
      if (archived) await sidebar.getByRole('button', { name: 'Archive', exact: true }).click();
      await applyChoices(page, sidebar, 'project', group.choices);
      await applyChoices(page, sidebar, 'status', [status.name]);
      await expect.poll(() => nativeCalls(mockAside).some(params =>
        params.get('archived') === (archived ? 'only' : 'exclude')
        && params.getAll('status').join(',') === status.id
        && (group.choices.length === 0
          ? !params.has('projectId') && !params.has('noProject')
          : params.getAll('projectId').join(',') === group.ids.filter(Boolean).join(',')
            && params.has('noProject') === (group.ids as readonly (string | null)[]).includes(null)))).toBe(true);
      await expectRows(sidebar, group.ids.map(id => featured.get(id)!.id));
      await expect(sidebar.getByRole('button', { name: 'Filter by status' })).toHaveText(status.name);
      const view = sidebar.getByRole('button', { name: archived ? 'Archive' : 'Chats', exact: true });
      await expect(view).toHaveAttribute('aria-pressed', 'true');
    });
  }
});

type MenuLocation = 'recent' | 'all' | 'archive' | 'header';
const MUTATION_TARGET = 'matrixmenuentry';
const MUTATION_TITLE = 'Agency notes';
const CONVERSATION_OPTION_PATH = '/api/sessions/' + MUTATION_TARGET;
const NATIVE_OPTION_PATH = '/api/native/sessions/' + MUTATION_TARGET;

async function mutationFixture(page: Page, mock: MockAside, location: MenuLocation, changes: Partial<Session> = {}, select = location === 'header') {
  const entries = [
    record(SESSION_A, 'Current conversation'),
    record(MUTATION_TARGET, MUTATION_TITLE, { mtime: 1_800_000_004, archived: location === 'archive', ...changes }),
    record(SESSION_B, 'Unrelated conversation', { mtime: 1_800_000_001 }),
  ];
  storeSessions(mock, entries);
  mock.preferences.sidebarRecentChatLimit = 1;
  await enter(page, select ? MUTATION_TARGET : SESSION_A);
  if (location === 'header') return;
  const sidebar = await conversations(page);
  if (location !== 'recent') await expanded(sidebar);
  if (location === 'archive') await sidebar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(row(sidebar, MUTATION_TARGET)).toBeVisible();
  return sidebar;
}

async function options(page: Page, sidebar?: Locator, title = MUTATION_TITLE) {
  const trigger = sidebar ? sidebar.getByRole('button', { name: `Options for ${title}`, exact: true })
    : page.getByRole('button', { name: 'Session options', exact: true });
  await trigger.click();
  return page.getByRole('menu', { name: 'Conversation options', exact: true });
}

const RENAME_VALUES = [
  { name: 'trim a padded title', raw: '   Lenses • Paris   ', value: 'Lenses • Paris' },
  { name: 'keep composed accents via Enter', raw: 'Café à Montréal', value: 'Café à Montréal', enter: true },
  { name: 'keep right-to-left text', raw: 'البحث الأول', value: 'البحث الأول' },
  { name: 'save a maximum-length title via Enter', raw: 'A'.repeat(120), value: 'A'.repeat(120), enter: true },
  { name: 'reject whitespace on Save', raw: '   ' },
];

test.describe('library rename', () => {
  let scenario = 151;
  for (const change of RENAME_VALUES) for (const location of ['all', 'header'] as const) {
    test(label(scenario++, `${change.name} from ${location}`), async ({ page, mockAside }) => {
      const sidebar = await mutationFixture(page, mockAside, location);
      const menu = await options(page, sidebar);
      await menu.getByRole('menuitem', { name: 'Rename', exact: true }).click();
      const rename = page.getByRole('dialog', { name: 'Rename conversation', exact: true });
      const input = rename.getByRole('textbox', { name: 'Conversation name' });
      const save = rename.getByRole('button', { name: 'Save', exact: true });
      await expect(input).toHaveValue(MUTATION_TITLE);
      await input.fill(change.raw);
      if (!change.value) {
        await expect(save).toBeDisabled();
        await input.press('Enter');
        await expect(rename).toBeVisible();
        await rename.getByRole('button', { name: 'Cancel' }).click();
        await expect(rename).toHaveCount(0);
      } else {
        if (change.enter) await input.press('Enter');
        else await save.click();
        await expect(rename).toHaveCount(0);
        await expect.poll(() => mockAside.sessions.find(item => item.id === MUTATION_TARGET)?.title).toBe(change.value);
      }
      const safeTitle = change.value ?? MUTATION_TITLE;
      if (sidebar) await expect(row(sidebar, MUTATION_TARGET)).toHaveText(safeTitle);
      else await expect(page.locator('#header').getByText(safeTitle, { exact: true })).toBeVisible();
      const requests = mockAside.calls.filter(call => call.method === 'PATCH' && call.path === CONVERSATION_OPTION_PATH);
      expect(requests.map(call => call.body)).toEqual(change.value ? [{ title: change.value }] : []);
    });
  }
});

const PIN_FLOW = [
  { name: 'recent list', location: 'recent' },
  { name: 'expanded list', location: 'all' },
  { name: 'archived list', location: 'archive' },
  { name: 'selected header', location: 'header' },
  { name: 'rejected update', location: 'all', fails: true },
] as const;

test.describe('library pin', () => {
  let scenario = 161;
  for (const starting of [false, true]) for (const flow of PIN_FLOW) {
    test(label(scenario++, `${starting ? 'unpin' : 'pin'} in ${flow.name}`), async ({ page, mockAside }) => {
      const sidebar = await mutationFixture(page, mockAside, flow.location, { pinned: starting, isPinned: starting });
      const menu = await options(page, sidebar);
      const before = starting ? 'Unpin conversation' : 'Pin conversation';
      const after = starting ? 'Pin conversation' : 'Unpin conversation';
      const release = 'fails' in flow ? mockAside.holdNextRequest('PATCH', CONVERSATION_OPTION_PATH, 503) : undefined;
      await menu.getByRole('menuitem', { name: before, exact: true }).click();
      if (release) {
        try {
          await options(page, sidebar);
          await expect(menu.getByRole('menuitem', { name: after, exact: true })).toBeVisible();
          await page.keyboard.press('Escape');
        } finally { release(); }
        await expect(page.getByRole('alert')).toContainText("Couldn't update the conversation");
      } else {
        await expect.poll(() => mockAside.sessions.find(item => item.id === MUTATION_TARGET)?.isPinned).toBe(!starting);
      }
      await options(page, sidebar);
      await expect(menu.getByRole('menuitem', { name: release ? before : after, exact: true })).toBeVisible();
      expect(mockAside.calls.filter(call => call.method === 'PATCH' && call.path === CONVERSATION_OPTION_PATH).map(call => call.body))
        .toEqual([{ isPinned: !starting }]);
    });
  }
});

const READ_FLOW = [
  { name: 'recent row', location: 'recent' },
  { name: 'all chats row', location: 'all' },
  { name: 'archive row', location: 'archive' },
  { name: 'recent row rollback', location: 'recent', fails: true },
  { name: 'archive row rollback', location: 'archive', fails: true },
] as const;

test.describe('library read state', () => {
  let scenario = 171;
  for (const unread of [false, true]) for (const flow of READ_FLOW) {
    test(label(scenario++, `mark as ${unread ? 'read' : 'unread'} from ${flow.name}`), async ({ page, mockAside }) => {
      const sidebar = (await mutationFixture(page, mockAside, flow.location, { unread }))!;
      const menu = await options(page, sidebar);
      const before = unread ? 'Mark as read' : 'Mark as unread';
      const after = unread ? 'Mark as unread' : 'Mark as read';
      const requestPath = NATIVE_OPTION_PATH + (unread ? '/read' : '/unread');
      const release = 'fails' in flow ? mockAside.holdNextRequest('POST', requestPath, 503) : undefined;
      await menu.getByRole('menuitem', { name: before, exact: true }).click();
      if (release) {
        try {
          await expect(row(sidebar, MUTATION_TARGET).getByRole('img', { name: 'Unread' })).toHaveCount(unread ? 0 : 1);
        } finally { release(); }
        await expect(page.getByRole('alert')).toContainText("Couldn't update the conversation");
      } else {
        await expect(page.getByText(unread ? 'Marked as read.' : 'Marked as unread.', { exact: true })).toBeVisible();
        expect(mockAside.sessions.find(item => item.id === MUTATION_TARGET)?.unread).toBe(!unread);
      }
      await expect(row(sidebar, MUTATION_TARGET).getByRole('img', { name: 'Unread' })).toHaveCount((release ? unread : !unread) ? 1 : 0);
      await options(page, sidebar);
      await expect(menu.getByRole('menuitem', { name: release ? before : after, exact: true })).toBeVisible();
      expect(mockAside.calls.filter(call => call.method === 'POST' && call.path === requestPath)).toHaveLength(1);
    });
  }
});

const ARCHIVE_FLOW = [
  { name: 'immediate response', delayed: false },
  { name: 'slow response', delayed: true },
  { name: 'failed response', delayed: true, fails: true },
  { name: 'a pinned chat', delayed: false, pinned: true },
  { name: 'an unread chat', delayed: false, unread: true },
] as const;

test.describe('library archive state', () => {
  let scenario = 181;
  for (const archived of [false, true]) for (const flow of ARCHIVE_FLOW) {
    test(label(scenario++, `${archived ? 'unarchive' : 'archive'} with ${flow.name}`), async ({ page, mockAside }) => {
      const sidebar = (await mutationFixture(page, mockAside, archived ? 'archive' : 'all', {
        unread: 'unread' in flow,
        pinned: 'pinned' in flow,
        isPinned: 'pinned' in flow,
      }))!;
      const requestPath = NATIVE_OPTION_PATH + (archived ? '/unarchive' : '/archive');
      const release = flow.delayed ? mockAside.holdNextRequest('POST', requestPath, 'fails' in flow ? 503 : undefined) : undefined;
      const menu = await options(page, sidebar);
      await menu.getByRole('menuitem', { name: archived ? 'Unarchive' : 'Archive', exact: true }).click();
      try {
        await expect(row(sidebar, MUTATION_TARGET)).toHaveCount(0);
      } finally { release?.(); }
      if ('fails' in flow) {
        await expect(page.getByRole('alert')).toContainText("Couldn't update the conversation");
        await expect(row(sidebar, MUTATION_TARGET)).toBeVisible();
      } else {
        await expect(page.getByText(archived ? 'Conversation restored.' : 'Conversation archived.', { exact: true })).toBeVisible();
        await sidebar.getByRole('button', { name: archived ? 'Chats' : 'Archive', exact: true }).click();
        await expect(row(sidebar, MUTATION_TARGET)).toBeVisible();
      }
      expect(mockAside.calls.filter(call => call.method === 'POST' && call.path === requestPath)).toHaveLength(1);
    });
  }
});

const DELETE_OUTCOMES = ['confirm', 'cancel', 'escape', 'request rejected', 'running chat'] as const;

test.describe('library delete', () => {
  let scenario = 191;
  for (const outcome of DELETE_OUTCOMES) for (const selected of [true, false]) {
    test(label(scenario++, `delete ${selected ? 'the selected' : 'a background'} chat with ${outcome}`), async ({ page, mockAside }) => {
      const startId = selected ? MUTATION_TARGET : SESSION_A;
      const sidebar = await mutationFixture(page, mockAside, selected ? 'header' : 'all', { status: outcome === 'running chat' ? 'running' : 'idle' }, selected);
      const menu = await options(page, sidebar);
      const button = menu.getByRole('menuitem', { name: 'Delete conversation', exact: true });
      const confirmation = page.getByRole('dialog', { name: 'Delete conversation?', exact: true });
      if (outcome === 'running chat') {
        await expect(button).toBeDisabled();
        await expect(confirmation).toHaveCount(0);
      } else {
        await button.click();
        await expect(confirmation).toContainText(MUTATION_TITLE);
        if (outcome === 'cancel') await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
        else if (outcome === 'escape') await page.keyboard.press('Escape');
        else {
          const release = outcome === 'request rejected' ? mockAside.holdNextRequest('DELETE', CONVERSATION_OPTION_PATH, 503) : undefined;
          await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
          release?.();
          if (release) await expect(page.getByRole('alert')).toContainText("Couldn't delete");
          else await expect(page.getByText('Conversation deleted.', { exact: true })).toBeVisible();
        }
        await expect(confirmation).toHaveCount(0);
      }
      await expect(page).toHaveURL(selected && outcome === 'confirm' ? /\/$/ : new RegExp(`/c/${startId}$`));
      expect(mockAside.sessions.some(item => item.id === MUTATION_TARGET)).toBe(outcome !== 'confirm');
      const requests = mockAside.calls.filter(call => call.method === 'DELETE' && call.path === CONVERSATION_OPTION_PATH);
      expect(requests).toHaveLength(outcome === 'confirm' || outcome === 'request rejected' ? 1 : 0);
    });
  }
});

const AGENT_ID = 'matrixagent0001';
const SECOND_AGENT_ID = 'matrixagent0002';
const AGENT_TITLE = 'Inspect layout variants';
const AGENT_CASES = [
  { name: 'completed child', title: AGENT_TITLE, status: 'idle', button: 'Open' },
  { name: 'running child', title: AGENT_TITLE, status: 'running', button: 'Open & follow up' },
  { name: 'suspended child', title: AGENT_TITLE, status: 'suspended', button: 'Open & follow up' },
  { name: 'failed child', title: AGENT_TITLE, status: 'errored', button: 'Open' },
  { name: 'metadata-only child', status: 'idle', metadata: true, button: 'Open' },
  { name: 'matched metadata', status: 'idle', metadata: true, child: true, button: 'Open' },
] as const;
const AGENT_OUTCOMES = [
  'has history', 'empty idle history', 'missing endpoint', 'temporary failure then retry', 'second agent wins slow history race',
] as const;

function childReply(mock: MockAside, id: string) {
  mock.messages.set(id, [{
    seq: 500_003, ts: 1_800_000_000_000, role: 'assistant',
    blocks: [{ type: 'text', text: `Restored transcript for ${id}.` }],
  }]);
}

test.describe('library agent handoff into a transcript', () => {
  let scenario = 201;
  for (const agent of AGENT_CASES) for (const outcome of AGENT_OUTCOMES) {
    test(label(scenario++, `open a ${agent.name} when history ${outcome}`), async ({ page, mockAside }) => {
      const isMetadata = 'metadata' in agent;
      const children: { id: string; title?: string; status: string }[] = 'title' in agent || 'child' in agent ? [{ id: AGENT_ID, status: agent.status, ...('title' in agent ? { title: agent.title } : {}) }] : [];
      if (outcome === 'second agent wins slow history race') children.push({ id: SECOND_AGENT_ID, status: 'idle', title: 'Second agent' });
      mockAside.workspace = {
        ...mockAside.workspace,
        children,
        subagents: isMetadata ? [{ sessionId: AGENT_ID, description: AGENT_TITLE, progress: 'Agent checked dimensions.' }] : [],
      };
      for (const [id, title] of [[AGENT_ID, AGENT_TITLE], [SECOND_AGENT_ID, 'Second agent']]) {
        await page.route(`**/api/native/sessions/${id}?brief=true`, route => route.fulfill({
          json: { session: { id, title, status: 'idle' }, children: [], subagents: [] },
        }));
      }

      const agentPath = `/api/sessions/${AGENT_ID}/messages`;
      let release: (() => void) | undefined;
      if (outcome === 'has history' || outcome === 'temporary failure then retry' || outcome === 'second agent wins slow history race') childReply(mockAside, AGENT_ID);
      if (outcome === 'missing endpoint') mockAside.allowConsoleError(/404|not found/i);
      if (outcome !== 'has history' && outcome !== 'empty idle history') {
        const status = outcome === 'missing endpoint' ? 404 : outcome === 'temporary failure then retry' ? 503 : undefined;
        release = mockAside.holdNextRequest('GET', agentPath, status);
      }
      if (outcome === 'second agent wins slow history race') childReply(mockAside, SECOND_AGENT_ID);

      await enter(page);
      const draft = page.locator('#draft');
      await draft.fill('Keep parent context');
      await draft.blur();
      await page.getByRole('button', { name: /^Open agents,/ }).click();
      const popup = page.getByRole('dialog', { name: 'Agents', exact: true });
      const card = popup.getByRole('article').filter({ hasText: AGENT_TITLE });
      const open = card.getByRole('button', { name: agent.button, exact: true });
      if (isMetadata) await expect(card.getByText('Agent checked dimensions.', { exact: true })).toBeVisible();
      await open.click();

      if (outcome === 'second agent wins slow history race') {
        try {
          await expect(card.getByRole('button', { name: 'Opening…', exact: true })).toBeDisabled();
          await popup.getByRole('article').filter({ hasText: 'Second agent' }).getByRole('button', { name: 'Open', exact: true }).click();
          await expect(page).toHaveURL(new RegExp(`/c/${SECOND_AGENT_ID}$`));
        } finally { release?.(); }
        await expect(page.getByRole('article', { name: 'Response' })).toHaveText(`Restored transcript for ${SECOND_AGENT_ID}.`);
        await expect(popup).toHaveCount(0);
        return;
      }
      if (release) {
        try {
          await expect(card.getByRole('button', { name: 'Opening…', exact: true })).toBeDisabled();
          await expect(page).toHaveURL(new RegExp(`/c/${SESSION_A}$`));
        } finally { release(); }
      }
      if (outcome !== 'has history') {
        await expect(page.getByText("Couldn't open this agent’s conversation. Try again.", { exact: true })).toBeVisible();
        await expect(draft).toHaveValue('Keep parent context');
        await expect(page).toHaveURL(new RegExp(`/c/${SESSION_A}$`));
        await expect(open).toBeEnabled();
        if (outcome !== 'temporary failure then retry') return;
        await open.click();
      }
      await expect(popup).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/c/${AGENT_ID}$`));
      await expect(page.locator('#header').getByText(AGENT_TITLE, { exact: true })).toBeVisible();
      await expect(page.getByRole('article', { name: 'Response' })).toHaveText(`Restored transcript for ${AGENT_ID}.`);
    });
  }
});

const ROUTED_ID = 'matrixroutex002';
const NAVIGATION_STATES = [
  { name: 'an ordinary chat', attributes: {} },
  { name: 'a pinned chat', attributes: { pinned: true, isPinned: true } },
  { name: 'an unread chat', attributes: { unread: true } },
  { name: 'an archived chat', attributes: { archived: true } },
] as const;
const ENTRY_PATHS = [
  'direct link overrides saved selection', 'restore the saved chat at the root', 'sidebar selection with Browser Back',
  'return from Settings', 'standalone Home Screen route replaces history',
] as const;

async function openRoutedFromList(page: Page, archived: boolean) {
  const sidebar = await conversations(page);
  if (archived) {
    await expanded(sidebar);
    await sidebar.getByRole('button', { name: 'Archive', exact: true }).click();
  }
  await row(sidebar, ROUTED_ID).click();
}

test.describe('library navigation paths', () => {
  let scenario = 231;
  for (const state of NAVIGATION_STATES) for (const path of ENTRY_PATHS) {
    test(label(scenario++, `${path} with ${state.name}`), async ({ page, mockAside }) => {
      const archived = 'archived' in state.attributes;
      const title = 'Selected archive or saved chat';
      const entries = [
        record(SESSION_A, 'Starting conversation'),
        record(ROUTED_ID, title, { ...state.attributes, mtime: 1_800_000_004 }),
        record(SESSION_B, 'Active neighboring chat'),
      ];
      storeSessions(mockAside, entries);
      mockAside.preferences.sidebarRecentChatLimit = 1;
      await page.route(`**/api/native/sessions/${ROUTED_ID}?brief=true`, route => route.fulfill({
        json: { session: { id: ROUTED_ID, status: 'idle', title }, children: [] },
      }));
      if (path === 'standalone Home Screen route replaces history') {
        await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
      }
      if (path === 'direct link overrides saved selection') {
        await page.addInitScript(previous => {
          localStorage.setItem('lastSession', previous);
          localStorage.setItem('lastSessionMode', 'session');
        }, SESSION_A);
        await enter(page, ROUTED_ID);
      } else if (path === 'restore the saved chat at the root') {
        await page.addInitScript(saved => {
          localStorage.setItem('lastSession', saved);
          localStorage.setItem('lastSessionMode', 'session');
        }, ROUTED_ID);
        await page.goto('/');
        await expect(page).toHaveURL(/\/$/);
      } else if (path === 'return from Settings') {
        await enter(page, ROUTED_ID);
        const sidebar = await conversations(page);
        await sidebar.getByRole('button', { name: 'Settings', exact: false }).click();
        const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
        await expect(settings).toBeVisible();
        await settings.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(settings).toHaveCount(0);
      } else {
        await enter(page);
        const originalLength = await page.evaluate(() => history.length);
        await openRoutedFromList(page, archived);
        if (path === 'standalone Home Screen route replaces history') {
          expect(await page.evaluate(() => history.length)).toBe(originalLength);
        }
      }
      if (path !== 'restore the saved chat at the root') await expect(page).toHaveURL(new RegExp(`/c/${ROUTED_ID}$`));
      await expect(page.getByRole('article', { name: 'Response' })).toContainText(`Stored reply for ${ROUTED_ID}.`);
      await expect(page.locator('#header').getByText(title, { exact: true })).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem('lastSession'))).toBe(ROUTED_ID);
      if (path === 'sidebar selection with Browser Back') {
        await page.goBack();
        await expect(page).toHaveURL(new RegExp(`/c/${SESSION_A}$`));
        await expect(page.getByRole('article', { name: 'Response' })).toContainText('Hello from the assistant.');
      }
    });
  }
});
