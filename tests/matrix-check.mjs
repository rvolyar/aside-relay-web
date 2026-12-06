import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const output = resolve('output/playwright/matrix');
const jsonPath = resolve(output, 'results.json');
const focused = process.argv[2] === 'media-offset';
if (process.argv[2] && !focused) throw new Error('Unknown matrix scope');
const expectedScenarios = focused ? 4 : 1_000;
const expectedProjects = focused ? ['mobile-webkit'] : ['desktop-chromium', 'mobile-webkit'];

mkdirSync(output, { recursive: true });
rmSync(jsonPath, { force: true });
const args = ['node_modules/@playwright/test/cli.js', 'test', '--config=playwright.matrix.config.ts', '--reporter=list,json'];
if (focused) args.push('--project=mobile-webkit', '--grep=^.*AUD-A0(60|61|68|69)\\b');
const child = spawnSync(process.execPath, args, {
  stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: jsonPath },
});
if (child.error || child.signal) throw child.error ?? new Error(`Playwright terminated with signal ${child.signal}`);
const report = JSON.parse(readFileSync(jsonPath, 'utf8'));
const scenarios = new Map();
let failed = 0;
let executed = 0;

function walk(suite) {
  for (const spec of suite.specs ?? []) {
    const key = spec.file + ':' + spec.title;
    if (scenarios.has(key)) throw new Error(`Duplicate scenario: ${key}`);
    const projects = new Set();
    for (const test of spec.tests) {
      if (projects.has(test.projectName)) throw new Error(`Duplicate project for ${key}`);
      projects.add(test.projectName);
      const final = test.results.at(-1)?.status;
      if (final && final !== 'skipped') executed++;
      if (test.expectedStatus !== 'passed' || final !== 'passed') failed++;
    }
    if (projects.size !== expectedProjects.length || !expectedProjects.every(project => projects.has(project))) {
      throw new Error(`Incomplete project coverage for ${key}`);
    }
    scenarios.set(key, projects);
  }
  for (const nested of suite.suites ?? []) walk(nested);
}
for (const suite of report.suites) walk(suite);
if (report.errors.length || scenarios.size !== expectedScenarios || executed !== expectedScenarios * expectedProjects.length) {
  throw new Error(`Incomplete matrix: ${scenarios.size} scenarios, ${executed} executions, ${report.errors.length} runner errors`);
}
if (!failed && child.status !== 0) throw new Error(`Playwright exited with status ${child.status}`);
console.log(`Verified ${scenarios.size} distinct scenarios and ${executed} browser executions.`);
console.log(`MATRIX_FAILURES=${failed}`);
process.exitCode = failed ? 1 : 0;
