import type { Locator, Page } from '@playwright/test';
import { BROWSER_TAB_ID, BROWSER_TAB_TITLE, BROWSER_TAB_URL, expect, SESSION_A, suspensionKey, test, type MockAside } from '../fixture';

const BASE = `/api/native/sessions/${SESSION_A}/command`;
const HANDOFF_CALL = 'matrix-handoff';
const promptTitle = 'Matrix request';
const button = (scope: Locator | Page, name: string) => scope.getByRole('button', { name, exact: true });
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true });
const browser = (page: Page) => dialog(page, 'Browser');
const handoff = (page: Page) => page.getByRole('region', { name: 'Browser handoff', exact: true });
let scenario = 191;
function caseId() { return 'W' + String(scenario++).padStart(3, '0'); }

const commandBodies = (fixture: MockAside) => fixture.calls.filter(call => call.path === BASE).map(call => call.body);
function suspend(fixture: MockAside, spec: Record<string, unknown>, toolState?: Record<string, unknown>) {
  fixture.workspace = {
    status: 'suspended',
    title: 'Matrix session',
    summary: 'Waiting to continue.',
    toolState,
    suspension: { title: promptTitle, toolCallId: 'matrix-approval-tool', ...spec }
  };
}

async function openPrompt(page: Page, hostOnly = false) {
  await page.goto(`/c/${SESSION_A}`);
  await button(page, promptTitle + (hostOnly ? ' Review' : ' Respond')).click();
  const prompt = dialog(page, promptTitle);
  await expect(prompt).toBeVisible();
  return prompt;
}

async function sendDecision(prompt: Locator, label: string, mobile: boolean) {
  if (mobile) await button(prompt, label).tap();
  else await button(prompt, label).click();
}

const approvalScopes = [
  { type: 'browser', action: 'read', url: 'https://docs.example.test/', message: 'Read browser · https://docs.example.test/' },
  { type: 'network', url: 'https://api.example.test', message: 'Access network · https://api.example.test' },
  { type: 'tool', tool: 'Read synthetic inventory', message: 'Run Read synthetic inventory' },
  { type: 'file', mode: 'read', path: '/tmp/matrix-example.txt', message: 'Read /tmp/matrix-example.txt' },
  { type: 'file', mode: 'write', message: 'Write a file' },
];

for (const scopeSpec of approvalScopes) {
  for (const choice of [
    { button: 'Allow', always: false }, { button: 'Deny', always: false },
    { button: 'Allow', always: true }, { button: 'Deny', always: true },
  ]) {
    test(caseId() + ' Approval ' + scopeSpec.message + ' · ' + choice.button + (choice.always ? ' remembered' : ' once'), async ({ page, mockAside, isMobile }) => {
      const { message, ...scope } = scopeSpec;
      suspend(mockAside, { kind: 'approval', request: { scope } });
      const key = suspensionKey(mockAside.workspace.suspension);
      const prompt = await openPrompt(page);
      await expect(prompt.getByText(message, { exact: true })).toBeVisible();
      const remember = prompt.getByRole('checkbox', { name: 'Remember this decision for this permission' });
      await expect(remember).not.toBeChecked();
      if (choice.always) await remember.check();
      expect(commandBodies(mockAside)).toHaveLength(0);
      await sendDecision(prompt, choice.button, isMobile);
      await expect(prompt).toBeHidden();
      expect(commandBodies(mockAside)).toEqual([{ command: 'resolve-suspension', suspensionKey: key, response: {
        verdict: choice.button.toLowerCase(), always: choice.always,
      } }]);
      await expect(page).toHaveURL(`/c/${SESSION_A}`);
    });
  }
}

const localOnly = [
  { label: 'Computer access', spec: { request: { scope: { type: 'computer' } } }, explanation: 'Access this computer' },
  { label: 'Native network request', spec: { requestId: 'native-id', request: { scope: { type: 'network' } } }, explanation: 'Access network' },
  { label: 'Native browser request', spec: { requestId: 'browser-native', request: { scope: { type: 'browser', action: 'modify' } } }, explanation: 'Modify browser' },
  { label: 'Non-replayable tool', spec: { request: { scope: { type: 'tool', tool: 'Synthetic UI tool' } } }, explanation: 'Run Synthetic UI tool', toolState: { computerUse: { nonReplayable: { toolCallId: 'matrix-approval-tool' } } } },
] as const;
for (const rule of localOnly) {
  for (const dismissal of ['close', 'native resolution'] as const) {
    test(caseId() + ' Host-only prompt ' + rule.label + ' · ' + dismissal, async ({ page, mockAside }) => {
      suspend(mockAside, { kind: 'permission-approval', ...rule.spec }, 'toolState' in rule ? rule.toolState : undefined);
      const prompt = await openPrompt(page, true);
      await expect(prompt.getByText(rule.explanation, { exact: true })).toBeVisible();
      await expect(prompt.getByText(/Review this request in Aside on your Mac/)).toBeVisible();
      await expect(button(prompt, 'Allow')).toHaveCount(0);
      await expect(button(prompt, 'Deny')).toHaveCount(0);
      await expect(prompt.getByRole('checkbox')).toHaveCount(0);
      if (dismissal === 'close') {
        await button(prompt, 'Close').click();
        await expect(button(page, promptTitle + ' Review')).toBeVisible();
      } else {
        mockAside.workspace = { ...mockAside.workspace, status: 'running', suspension: undefined };
        await expect(button(page, promptTitle + ' Review')).toHaveCount(0);
      }
      await expect(prompt).toBeHidden();
      expect(commandBodies(mockAside)).toEqual([]);
    });
  }
}

const baseQuestion = { id: 'q-matrix', header: 'Choice', question: 'Which sample?', options: [
  { id: 'alpha', label: 'Alpha sample', description: 'First choice' },
  { id: 'beta', title: 'Beta sample' },
  'Gamma sample',
] };
const additionalQuestion = { id: 'q-extra', header: 'Scope', question: 'Which scope?', options: ['Light', 'Full'] };
const askVariants = [
  'single choice', 'string option', 'multiple selections', 'remove selection',
  'enter custom', 'replace custom with choice', 'replace choice with custom', 'whitespace is not a custom answer',
  'two questions', 'cancel question', 'dismiss without cancellation', 'retain answer after failed submit',
] as const;
for (const mode of askVariants) {
  test(caseId() + ' Question prompt · ' + mode, async ({ page, mockAside, isMobile }) => {
    mockAside.allowConsoleError(/503/);
    const multiple = mode === 'multiple selections' || mode === 'remove selection';
    const question = { ...baseQuestion, allowsMultiple: multiple };
    const questions = mode === 'two questions' ? [question, additionalQuestion] : [question];
    const field = (prompt: Locator) => prompt.getByLabel('Custom answer', { exact: true }).first();
    suspend(mockAside, { kind: 'ask-user-question', request: { questions, message: 'Choose test data.' } });
    const key = suspensionKey(mockAside.workspace.suspension);
    if (mode === 'retain answer after failed submit') {
      let attempt = 0;
      await page.route('**' + BASE, route => {
        attempt += 1;
        return attempt === 1 ? route.fulfill({ status: 503, json: { detail: 'Synthetic lost response' } }) : route.fallback();
      });
    }
    const prompt = await openPrompt(page);
    const choice = (name: string) => prompt.getByRole(multiple ? 'checkbox' : 'radio', { name: new RegExp(name) });
    const choose = (name: string) => choice(name).check();
    let expected = 'Beta sample';
    if (mode === 'dismiss without cancellation') {
      await button(prompt, 'Close').click();
      await expect(prompt).toBeHidden();
      await expect(button(page, promptTitle + ' Respond')).toBeVisible();
      expect(commandBodies(mockAside)).toEqual([]);
      return;
    }
    if (mode === 'cancel question') {
      await button(prompt, 'Cancel').click();
      await expect(prompt).toBeHidden();
      expect(commandBodies(mockAside)).toEqual([{ command: 'cancel-question', suspensionKey: key }]);
      return;
    }
    if (mode === 'whitespace is not a custom answer') {
      await field(prompt).fill('   ');
      await expect(button(prompt, 'Submit')).toBeDisabled();
      expect(commandBodies(mockAside)).toEqual([]);
      return;
    }
    if (mode === 'single choice') await choose('Beta sample');
    if (mode === 'string option') {
      await choose('Gamma sample');
      expected = 'Gamma sample';
    }
    if (mode === 'multiple selections' || mode === 'remove selection') {
      await choose('Alpha sample');
      await choose('Beta sample');
      expected = 'Alpha sample, Beta sample';
      if (mode === 'remove selection') {
        await choice('Alpha sample').uncheck();
        expected = 'Beta sample';
      }
    }
    if (mode === 'enter custom' || mode === 'retain answer after failed submit' || mode === 'replace choice with custom') {
      if (mode === 'replace choice with custom') await choose('Beta sample');
      await field(prompt).fill('  A precise answer  ');
      expected = 'custom: A precise answer';
    } else if (mode === 'replace custom with choice') {
      await field(prompt).fill('Old answer');
      await choose('Beta sample');
      await expect(field(prompt)).toHaveValue('');
    } else if (mode === 'two questions') {
      await choose('Beta sample');
      await choose('Full');
    }
    const outgoing = { command: 'resolve-suspension', suspensionKey: key, response: { answers: [
      { header: 'Choice', answer: expected },
      ...(mode === 'two questions' ? [{ header: 'Scope', answer: 'Full' }] : []),
    ] } };
    await sendDecision(prompt, 'Submit', isMobile);
    if (mode === 'retain answer after failed submit') {
      await expect(page.getByText('Could not send the response. Try again.', { exact: true })).toBeVisible();
      await expect(prompt).toBeVisible();
      await expect(field(prompt)).toHaveValue('  A precise answer  ');
      await sendDecision(prompt, 'Submit', isMobile);
    }
    await expect(prompt).toBeHidden();
    expect(commandBodies(mockAside)).toEqual([outgoing]);
  });
}

for (const mode of ['confirm', 'cancel', 'trim instructions', 'whitespace is cancellation', 'close', 'failed custom response retains text'] as const) {
  test(caseId() + ' Action confirmation · ' + mode, async ({ page, mockAside, isMobile }) => {
    mockAside.allowConsoleError(/503/);
    suspend(mockAside, { kind: 'action-confirmation', message: 'Continue with the synthetic task?' });
    const key = suspensionKey(mockAside.workspace.suspension);
    const sent: unknown[] = [];
    if (mode === 'failed custom response retains text') {
      await page.route('**' + BASE, route => {
        sent.push(route.request().postDataJSON());
        return sent.length === 1 ? route.fulfill({ status: 503, json: { detail: 'Synthetic lost response' } }) : route.fallback();
      });
    }
    const prompt = await openPrompt(page);
    await expect(prompt.getByText('Continue with the synthetic task?', { exact: true })).toBeVisible();
    const field = prompt.getByRole('textbox', { name: 'Custom answer', exact: true });
    if (mode === 'close') {
      await button(prompt, 'Close').click();
      await expect(prompt).toBeHidden();
      expect(commandBodies(mockAside)).toEqual([]);
      return;
    }
    if (mode === 'trim instructions' || mode === 'failed custom response retains text') await field.fill('  Keep the sample  ');
    if (mode === 'whitespace is cancellation') await field.fill('  ');
    const buttonName = mode === 'confirm' ? 'Confirm' : mode === 'trim instructions' || mode === 'failed custom response retains text' ? 'Send instructions' : 'Cancel action';
    const response = mode === 'confirm' ? { verdict: 'confirm' }
      : mode === 'trim instructions' || mode === 'failed custom response retains text' ? { verdict: 'cancel', instruction: 'Keep the sample' }
      : { verdict: 'cancel' };
    const expected = { command: 'resolve-suspension', suspensionKey: key, response };
    await sendDecision(prompt, buttonName, isMobile);
    if (mode === 'failed custom response retains text') {
      await expect(page.getByText('Could not send the response. Try again.', { exact: true })).toBeVisible();
      await expect(field).toHaveValue('  Keep the sample  ');
      await sendDecision(prompt, buttonName, isMobile);
      expect(sent).toEqual([expected, expected]);
    }
    await expect(prompt).toBeHidden();
    expect(commandBodies(mockAside)).toEqual([expected]);
  });
}

const handoffModes = [
  'one matching tab', 'unique active tab among matches', 'ambiguous active tabs', 'no matching tab',
  'matching tab asleep', 'close browser preserves handoff', 'hand back from chat', 'hand back from browser',
  'cancel from chat', 'browser redirect binding', 'retry rejected handback', 'outstanding handback disables duplicate',
  'different port does not match', 'native ended while viewing',
] as const;
for (const mode of handoffModes) {
  test(caseId() + ' Browser handoff · ' + mode, async ({ page, mockAside }) => {
    mockAside.allowConsoleError(/503/);
    const title = 'Synthetic handoff tab';
    const origin = 'https://approval.example.test';
    const base = { ...mockAside.tabs[0], active: false };
    mockAside.workspace = { status: 'idle', toolState: { handoff: { toolCallId: HANDOFF_CALL, origin, reason: 'Review synthetic data and return.' } } };
    const first = { ...base, targetId: 'handoff-tab', title, url: origin + '/form',
      active: mode === 'unique active tab among matches' || mode === 'ambiguous active tabs',
      loaded: mode !== 'matching tab asleep',
    };
    if (mode === 'no matching tab') {
      expect(mockAside.tabs[0].url).toBe(BROWSER_TAB_URL);
    } else if (mode === 'different port does not match') {
      mockAside.tabs.push({ ...first, url: origin + ':8443/form' });
    } else {
      mockAside.tabs.push(first);
      if (mode === 'unique active tab among matches' || mode === 'ambiguous active tabs') {
        mockAside.tabs.push({ ...first, targetId: 'handoff-other-tab', title: 'Other handoff candidate', url: origin + '/another', active: mode === 'ambiguous active tabs' });
      }
    }
    if (mode === 'browser redirect binding') {
      await page.route('**/api/native/browser/tabs/handoff-tab/control?*', route => {
        first.url = 'https://redirect.example.test/continued';
        first.title = 'Synthetic redirected page';
        return route.fulfill({ json: { ok: true, url: first.url, title: first.title } });
      });
    }
    if (mode === 'retry rejected handback') {
      let attempt = 0;
      await page.route('**' + BASE, route => {
        attempt += 1;
        return attempt === 1 ? route.fulfill({ status: 503, json: { detail: 'Synthetic unavailable' } }) : route.fallback();
      });
    }
    const expected = { command: 'end-browser-handoff', toolCallId: HANDOFF_CALL, handBack: mode !== 'cancel from chat' };
    await page.goto(`/c/${SESSION_A}`);
    const card = handoff(page);
    await expect(card.getByText('Your turn in approval.example.test', { exact: true })).toBeVisible();
    if (mode === 'hand back from chat' || mode === 'cancel from chat') {
      await button(card, mode === 'cancel from chat' ? 'Cancel handoff' : 'Hand back').click();
      await expect(card).toBeHidden();
      expect(commandBodies(mockAside)).toEqual([expected]);
      return;
    }
    if (mode === 'outstanding handback disables duplicate') {
      const release = mockAside.holdNextRequest('POST', BASE);
      try {
        await button(card, 'Hand back').click();
        await expect(button(card, 'Hand back')).toBeDisabled();
        await expect(button(card, 'Take over')).toBeDisabled();
        await expect(button(card, 'Cancel handoff')).toBeDisabled();
        await expect.poll(() => commandBodies(mockAside)).toEqual([expected]);
      } finally { release(); }
      await expect(card).toBeHidden();
      expect(commandBodies(mockAside)).toEqual([expected]);
      return;
    }
    await button(card, 'Take over').click();
    const view = browser(page);
    await expect(view).toBeVisible();
    const heading = (label: string) => view.getByRole('heading', { name: label, exact: true });
    if (mode === 'ambiguous active tabs' || mode === 'no matching tab' || mode === 'different port does not match') {
      await expect(view.getByText('Handoff tab unavailable', { exact: true })).toBeVisible();
      await expect(button(view, 'Control browser page')).toHaveCount(0);
      await expect(heading(BROWSER_TAB_TITLE)).toHaveCount(0);
    } else {
      await expect(heading(title)).toBeVisible();
      await expect(heading('Other handoff candidate')).toHaveCount(0);
      await expect(view.getByRole('link', { name: 'Open in your browser' })).toHaveCount(0);
      if (mode === 'matching tab asleep') {
        await expect(view.getByText('This tab is asleep', { exact: true })).toBeVisible();
        await expect(button(view, 'Go to address')).toBeDisabled();
      }
      if (mode === 'browser redirect binding') {
        await button(view, 'Control browser page').click();
        await expect(heading('Synthetic redirected page')).toBeVisible();
        await button(view, 'Close browser').click();
        await button(card, 'Take over').click();
        await expect(heading('Synthetic redirected page')).toBeVisible();
      }
      if (mode === 'hand back from browser' || mode === 'retry rejected handback') {
        await button(view, 'Hand back').click();
        if (mode === 'retry rejected handback') {
          await expect(view.getByText('Could not end the handoff. Try again if it is still active.', { exact: true })).toBeVisible();
          await expect(heading(title)).toBeVisible();
          await button(view, 'Hand back').click();
        }
        await expect(view.getByText('Handoff ended', { exact: true })).toBeVisible();
        await button(view, 'Close browser').click();
        await expect(card).toHaveCount(0);
        expect(commandBodies(mockAside)).toEqual([expected]);
        return;
      }
      if (mode === 'native ended while viewing') {
        mockAside.workspace = { ...mockAside.workspace, toolState: {} };
        await expect(view.getByText('Handoff ended', { exact: true })).toBeVisible();
        await expect(button(view, 'Control browser page')).toHaveCount(0);
      }
    }
    await button(view, 'Close browser').click();
    await expect(view).toBeHidden();
    if (mode === 'native ended while viewing') await expect(card).toHaveCount(0);
    else await expect(card).toBeVisible();
    expect(commandBodies(mockAside)).toEqual([]);
  });
}
