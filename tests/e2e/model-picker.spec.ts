import { expect, NEW_SESSION, SESSION_A, test } from './fixture';

test('a new iPhone chat can pick a model before opening the keyboard and send with it', async ({ page, mockAside }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-webkit', 'iPhone composer regression');
  await page.route('**/api/models', route => route.fulfill({
    json: {
      items: [
        { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'openai-codex', thinkingLevels: ['high', 'max'], supportsFastMode: false },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', provider: 'openai-codex', thinkingLevels: ['high'], supportsFastMode: false },
      ],
      current: { provider: 'openai-codex', modelId: 'gpt-6.1-terra', thinkingLevel: 'max', fastMode: false },
    },
  }));
  await page.goto(`/c/${SESSION_A}`);
  await expect(page.getByRole('article', { name: 'Response' })).toBeVisible();
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.blur();
  await expect(page.getByRole('button', { name: /^Choose model/ })).toBeHidden();

  await page.locator('#header').getByRole('button', { name: 'New chat', exact: true }).tap();
  await expect(page).toHaveURL(/\/$/);
  await composer.blur();
  await expect(composer).not.toBeFocused();
  await expect(page.getByRole('button', { name: 'Open browser', exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Choose model, GPT-6.1 Terra, Max', exact: true }).tap();
  const models = page.getByRole('dialog', { name: 'Models', exact: true });
  await expect(models).toBeVisible();
  await models.getByRole('button', { name: 'GPT-6.2 Sol, openai-codex', exact: true }).tap();
  await expect(models).toBeHidden();
  await expect(page.getByRole('button', { name: 'Choose model, GPT-6.2 Sol, High', exact: true })).toBeVisible();

  await composer.fill('Start a new chat with the selected model.');
  await page.getByRole('button', { name: 'Send message', exact: true }).tap();
  await expect(page).toHaveURL(`/c/${NEW_SESSION}`);
  await expect(page.getByRole('article', { name: 'Response' })).toContainText('Streamed assistant reply.');
  expect(mockAside.socketMessages.filter(message => message.op === 'run')).toMatchObject([
    { model: 'openai-codex/gpt-6.2-sol', effort: 'high', speed: 'default' },
  ]);
});
