import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

const port = 4176;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  ...baseConfig,
  testMatch: '**/matrix/*.spec.ts',
  testIgnore: [],
  fullyParallel: true,
  workers: 8,
  outputDir: 'output/playwright/matrix/results',
  use: { ...baseConfig.use, baseURL: origin },
  webServer: {
    command: 'node tests/serve.mjs',
    env: { RELAY_TEST_PORT: String(port) },
    url: origin,
    reuseExistingServer: false,
    timeout: 10_000,
  },
});
