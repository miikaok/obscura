import { defineConfig, devices } from '@playwright/test'

const large = { width: 402, height: 874 }
const small = { width: 375, height: 667 }
// Playwright's WebKit plays video through GStreamer, which now and then stalls for
// good on a machine with few cores. iOS does not use it. A test that needed
// another try is reported as flaky.
const retries = process.env.CI ? 2 : 0
const phone = { ...devices['iPhone 15'], deviceScaleFactor: 2 }

// Every test serves the build and a storage of its own: tests/support/network.ts.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  forbidOnly: Boolean(process.env.CI),
  workers: process.env.CI ? 1 : 3,
  fullyParallel: true,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    actionTimeout: 15_000,
    trace: 'retain-on-failure',
    locale: 'en-GB',
    timezoneId: 'Europe/Helsinki',
  },
  projects: [
    { name: 'chromium', use: { ...phone, browserName: 'chromium', viewport: large } },
    { name: 'webkit', retries, use: { ...phone, browserName: 'webkit', viewport: large } },
    {
      name: 'webkit-small',
      retries,
      testMatch: /(round-trip|screens)\.spec/,
      use: { ...phone, browserName: 'webkit', viewport: small },
    },
  ],
})
