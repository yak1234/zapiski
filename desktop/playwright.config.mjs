// Playwright (Electron e2e, `npm run e2e`). Windows stay hidden (ZAPISKI_HIDDEN=1 in each spec).
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test/e2e',
  testMatch: '**/*.spec.mjs',
  timeout: 300000,
  workers: 1,
  reporter: 'list',
});
