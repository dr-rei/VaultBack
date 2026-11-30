import { defineConfig, devices } from '@playwright/test';

// Browser smoke test: `npm run build` first, then `npm run test:e2e`. The global setup seeds a
// disposable DATA_DIR and starts dist/main.js on E2E_PORT; it never touches ./data.
const port = Number(process.env.VB_E2E_PORT || 3411);

export default defineConfig({
  testDir: './test/e2e',
  testMatch: '*.e2e.ts',
  globalSetup: './test/e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
});
