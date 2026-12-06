import type { Locator, Page } from '@playwright/test';
import { expect, SESSION_A, test } from '../fixture';

test.use({ serviceWorkers: 'block', actionTimeout: 6_000 });

const modes = [
  { name: 'explicit light on a dark device', preference: 'light', device: 'dark', active: 'light' },
  { name: 'explicit dark on a light device', preference: 'dark', device: 'light', active: 'dark' },
  { name: 'system light', preference: 'system', device: 'light', active: 'light' },
  { name: 'system dark', preference: 'system', device: 'dark', active: 'dark' },
] as const;
const controls = ['moderate text size', 'largest text size', 'interface font', 'transcript font', 'code font',
  'dark mode switch', 'color swatch and reset', 'active palette', 'inactive palette', 'explicit custom color'] as const;

const accent = (page: Page) => page.locator('html').evaluate(element => getComputedStyle(element).getPropertyValue('--primary').trim());
const textVariable = (page: Page, name: string) => page.locator('html').evaluate((element, name) => getComputedStyle(element).getPropertyValue(name).trim(), name);

async function settingsForChat(page: Page) {
  await page.goto('/c/' + SESSION_A);
  const menu = page.getByRole('button', { name: 'Open conversations' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: /^Settings/ }).click();
  return page.getByRole('dialog', { name: 'Settings', exact: true });
}

async function choose(settings: Locator, label: string, value: string) {
  const input = settings.getByLabel(label, { exact: true });
  await input.selectOption(value);
  await expect(input).toHaveValue(value);
  return input;
}

for (const [modeIndex, mode] of modes.entries()) {
  for (const [controlIndex, control] of controls.entries()) {
    const id = 179 + modeIndex * controls.length + controlIndex;
    test(`AUD-A${String(id).padStart(3, '0')} ${control} in ${mode.name}`, async ({ page, mockAside }) => {
      mockAside.tabs = [];
      await page.emulateMedia({ colorScheme: mode.device, reducedMotion: 'reduce' });
      await page.addInitScript(preference => {
        // Appearance persistence uses a full reload. The cache suite covers idle warming separately.
        Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } });
        if (!localStorage.getItem('asideTheme')) localStorage.setItem('asideTheme', preference);
      }, mode.preference);
      const settings = await settingsForChat(page);
      const root = page.locator('html');
      await expect(root).toHaveAttribute('data-theme', mode.active);
      const opposite = mode.active === 'light' ? 'dark' : 'light';
      const primary = settings.getByLabel('Primary color', { exact: true });
      let verifyReload: () => Promise<void>;

      switch (control) {
        case 'moderate text size':
        case 'largest text size': {
          const value = control === 'moderate text size' ? '125' : '200';
          const input = await choose(settings, 'Text size', value);
          await expect.poll(() => textVariable(page, '--text-size')).toBe(value + '%');
          verifyReload = async () => {
            await expect(input).toHaveValue(value);
            await expect.poll(() => textVariable(page, '--text-size')).toBe(value + '%');
          };
          break;
        }
        case 'interface font':
        case 'transcript font':
        case 'code font': {
          const font = control === 'interface font' ? { label: 'UI font', id: 'geist', family: 'Geist', variable: '--font-sans', untouched: '--font-content' }
            : control === 'transcript font' ? { label: 'Content font', id: 'noto-serif-kr', family: 'Noto Serif KR', variable: '--font-content', untouched: '--font-sans' }
              : { label: 'Code font', id: 'jetbrains-mono', family: 'JetBrains Mono', variable: '--font-code', untouched: '--font-content' };
          const before = await textVariable(page, font.untouched);
          const input = await choose(settings, font.label, font.id);
          await expect.poll(() => textVariable(page, font.variable)).toContain(font.family);
          expect(await textVariable(page, font.untouched)).toBe(before);
          verifyReload = async () => {
            await expect(input).toHaveValue(font.id);
            await expect.poll(() => textVariable(page, font.variable)).toContain(font.family);
          };
          break;
        }
        case 'dark mode switch': {
          const toggle = settings.getByRole('switch', { name: 'Dark mode', exact: true });
          await toggle.click();
          await expect(root).toHaveAttribute('data-theme', opposite);
          verifyReload = async () => {
            await expect(root).toHaveAttribute('data-theme', opposite);
            await expect(toggle).toHaveAttribute('aria-checked', String(opposite === 'dark'));
          };
          break;
        }
        case 'color swatch and reset': {
          const before = await accent(page);
          await settings.getByRole('button', { name: 'Primary color #f0b429', exact: true }).click();
          await expect.poll(() => accent(page)).toBe('#f0b429');
          verifyReload = async () => {
            await expect(primary).toHaveValue('#f0b429');
            await settings.getByRole('button', { name: 'Theme default', exact: true }).click();
            await expect.poll(() => accent(page)).toBe(before);
          };
          break;
        }
        case 'active palette':
        case 'inactive palette': {
          const target = control === 'active palette' ? mode.active : opposite;
          const parameter = target === 'light' ? 'Light theme' : 'Dark theme';
          const dropdown = settings.getByLabel(parameter, { exact: true });
          const choice = await dropdown.locator('option').nth(1).getAttribute('value');
          expect(choice).toBeTruthy();
          const meta = page.locator('meta[name="theme-color"]');
          const before = await meta.getAttribute('content');
          await choose(settings, parameter, choice!);
          if (control === 'active palette') await expect(meta).not.toHaveAttribute('content', before!);
          else await expect(meta).toHaveAttribute('content', before!);
          verifyReload = async () => {
            await expect(dropdown).toHaveValue(choice!);
            if (control === 'inactive palette') {
              await choose(settings, 'Theme mode', target);
              await expect(root).toHaveAttribute('data-theme', target);
            }
            await expect(meta).toHaveAttribute('content', /^#[\da-f]{6}$/i);
          };
          break;
        }
        case 'explicit custom color':
          await primary.fill('#197855');
          await expect.poll(() => accent(page)).toBe('#197855');
          verifyReload = async () => {
            await expect(primary).toHaveValue('#197855');
            await expect.poll(() => accent(page)).toBe('#197855');
          };
          break;
      }

      await page.reload();
      await verifyReload();
      const view = await settings.boundingBox();
      expect(view?.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
    });
  }
}
