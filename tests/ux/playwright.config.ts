import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';

export default defineConfig({
  testDir: '.',
  testMatch: 'capture.spec.ts',
  timeout: 30_000,
  workers: 1,
  reporter: 'list',
  outputDir: '../../output/playwright/ux',
  use: { baseURL: 'http://127.0.0.1:4175', serviceWorkers: 'block' },
  projects: [{ name: 'mobile-webkit', use: devices['iPhone 13'] }],
  webServer: {
    cwd: resolve(import.meta.dirname, '../..'),
    command: 'node tests/serve.mjs',
    url: 'http://127.0.0.1:4175',
    reuseExistingServer: false,
  },
});
