import type { Locator, Page } from '@playwright/test';
import { expect, SESSION_A, test } from '../fixture';

test.use({ serviceWorkers: 'block', actionTimeout: 6_000 });

type RenderCase = { name: string; markdown: string; verify: (reply: Locator, page: Page) => Promise<void> };
const shapes: RenderCase[] = [
  { name: 'wide table with a linked cell', markdown: [
    '| Roadmap category | Archived URL | Detailed status | Next owner |',
    '| --- | --- | --- | --- |',
    '| Planning | [Reference](https://example.test/a) | Needs approval before recording the start date | Design review team |',
  ].join('\n'), verify: async reply => {
    const tableRegion = reply.getByRole('region', { name: 'Response table' });
    await tableRegion.focus();
    await expect(tableRegion).toBeFocused();
    await expect(tableRegion.getByRole('columnheader')).toHaveCount(4);
    await expect(tableRegion.getByRole('cell', { name: 'Planning' })).toBeVisible();
    await expect(tableRegion.getByRole('link', { name: 'Reference' })).toHaveAttribute('href', 'https://example.test/a');
    const dimensions = await tableRegion.evaluate(element => ({ overflow: getComputedStyle(element).overflowX, width: element.clientWidth, contents: element.scrollWidth }));
    expect(dimensions.overflow).toBe('auto');
    if (dimensions.contents > dimensions.width) {
      await tableRegion.evaluate(element => { element.scrollLeft = 100; });
      await expect.poll(() => tableRegion.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    }
  } },
  { name: 'nested ordered checklist', markdown: '7. Begin the trip\n\n   - [x] First step completed\n   - [ ] Second step planned\n\n8. Finish the trip', verify: async reply => {
    await expect(reply.locator('ol')).toHaveAttribute('start', '7');
    const boxes = reply.getByRole('checkbox');
    await expect(boxes).toHaveCount(2);
    await expect(boxes.first()).toBeChecked();
    await expect(boxes.last()).not.toBeChecked();
    await expect(boxes.last()).toBeDisabled();
  } },
  { name: 'quoted syntax-highlighted Python', markdown: '> ~~~python\n> def square(x):\n>     return x * x\n> ~~~', verify: async reply => {
    const code = reply.getByRole('region', { name: 'python code' });
    await expect(code).toContainText('return x * x');
    await expect(code.locator('.hljs-keyword').first()).toHaveText('def');
    await code.focus();
    await expect(code).toBeFocused();
  } },
  { name: 'interactive HTML and source toggle', markdown: '```visual\n<button onclick="this.textContent=\'Clicked\'">Try it</button>\n```', verify: async reply => {
    const frame = reply.getByTitle('HTML visual');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    await frame.contentFrame().getByRole('button', { name: 'Try it' }).click();
    await expect(frame.contentFrame().getByRole('button', { name: 'Clicked' })).toBeVisible();
    await reply.getByRole('button', { name: 'Show visual source' }).click();
    await expect(reply.getByRole('region', { name: 'Visual source' })).toContainText('Try it');
    await reply.getByRole('button', { name: 'Show visual preview' }).click();
    await expect(frame.contentFrame().getByRole('button', { name: 'Clicked' })).toBeVisible();
  } },
  { name: 'fenced text with Markdown delimiters', markdown: '```text\n# heading literal\n| pipe | x |\n</main>\n```', verify: async reply => {
    const code = reply.getByRole('region', { name: 'text code' });
    await expect(code).toHaveText('# heading literal\n| pipe | x |\n</main>');
    await expect(reply.getByRole('heading')).toHaveCount(0);
    await expect(reply.getByRole('table')).toHaveCount(0);
  } },
  { name: 'long identifier next to inline code', markdown: 'Start\n\n' + 'abcdefghij'.repeat(140) + ' followed by `short-code` and end.', verify: async reply => {
    await expect(reply.getByText('short-code', { exact: true })).toBeVisible();
    await expect(reply).toContainText('followed by');
    expect(await reply.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  } },
  { name: 'escaped pipes inside a table cell', markdown: '| A | B |\n| --- | --- |\n| x \\| y | `a\\|b` |', verify: async reply => {
    const row = reply.getByRole('row').last();
    await expect(row.getByRole('cell')).toHaveCount(2);
    await expect(row.getByRole('cell', { name: 'x | y' })).toBeVisible();
    await expect(row.locator('code')).toHaveText('a|b');
  } },
  { name: 'multilingual heading and adjacent emphasis', markdown: '## 配送の更新\n\n**Перевірено** і *готово*.\n\n- العربية\n- 👩🏽‍💻 Relay', verify: async reply => {
    await expect(reply.getByRole('heading', { name: '配送の更新' })).toBeVisible();
    await expect(reply.locator('strong')).toHaveText('Перевірено');
    await expect(reply.locator('em')).toHaveText('готово');
    await expect(reply.getByRole('listitem')).toHaveText(['العربية', '👩🏽‍💻 Relay']);
  } },
  { name: 'Markdown external link beside literal HTML', markdown: '[A harmless reference](https://example.test/delivery)\n\n<b>literal tag</b>', verify: async reply => {
    const link = reply.getByRole('link', { name: 'A harmless reference' });
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /noopener/);
    await expect(reply.locator('b')).toHaveCount(0);
    await expect(reply).toContainText('literal tag');
  } },
  { name: 'nested quotations and horizontal divider', markdown: '> An outer note\n>\n>> An inner note\n\n---\n\nA separate reply.', verify: async reply => {
    await expect(reply.locator('blockquote blockquote')).toContainText('An inner note');
    await expect(reply.getByRole('separator')).toBeVisible();
    await expect(reply.getByText('A separate reply.', { exact: true })).toBeVisible();
  } },
];

const environments = [
  { name: 'compact phone', width: 320, height: 700, size: 100, theme: 'light' },
  { name: 'large text phone', width: 390, height: 844, size: 175, theme: 'light' },
  { name: 'dark landscape', width: 740, height: 420, size: 100, theme: 'dark' },
  { name: 'high density Home Screen', width: 402, height: 874, size: 125, theme: 'dark', standalone: true },
  { name: 'desktop-size accessibility text', width: 1024, height: 900, size: 200, theme: 'dark' },
] as const;

for (const [shapeIndex, shape] of shapes.entries()) {
  for (const [envIndex, env] of environments.entries()) {
    const id = 129 + shapeIndex * environments.length + envIndex;
    test(`AUD-A${String(id).padStart(3, '0')} ${shape.name} on ${env.name}`, async ({ page, mockAside }) => {
      mockAside.tabs = [];
      await page.setViewportSize({ width: env.width, height: env.height });
      await page.addInitScript(({ size, theme, standalone }) => {
        if (window !== window.top) return;
        localStorage.setItem('asideTextSize', String(size));
        localStorage.setItem('asideTheme', theme);
        if (standalone) Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
      }, { ...env, standalone: 'standalone' in env });
      mockAside.messages.get(SESSION_A)!.push({ seq: 2, role: 'assistant', ts: 1, blocks: [
        { type: 'text', text: shape.markdown },
      ] });
      await page.goto('/c/' + SESSION_A);
      const reply = page.getByRole('article', { name: 'Response' }).last();
      await expect(reply).toHaveAttribute('data-message-id', '2');
      await shape.verify(reply, page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', env.theme);
      const layout = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth,
        width: document.documentElement.scrollWidth, input: document.querySelector('#draft')?.getBoundingClientRect().bottom,
        height: innerHeight }));
      expect(layout.width).toBeLessThanOrEqual(layout.viewport + 1);
      expect(layout.input).toBeLessThanOrEqual(layout.height + 1);
    });
  }
}
