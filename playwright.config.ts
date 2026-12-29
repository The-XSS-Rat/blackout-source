import { defineConfig } from '@playwright/test';

// One end-to-end smoke test. The test starts its own server (NODE_ENV=test, throwaway database) and builds nothing:
// `npm run e2e` builds the client first.
export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.spec.ts',
  timeout: 240_000,
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: { browserName: 'chromium', trace: 'off', screenshot: 'only-on-failure', video: 'off', actionTimeout: 15_000 },
  expect: { timeout: 20_000 },
});
