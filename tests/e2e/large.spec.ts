// A film too large for one file object is saved as a stream. Run by name:
// it moves a gigabyte twice.
import { stat } from 'node:fs/promises'
import expected from '../../apps/web/src/acceptance/synthetic.json' with { type: 'json' }
import { sha256Of } from '../support/digest'
import {
  addPasskey,
  choosePin,
  createVault,
  enterPin,
  expect,
  install,
  installPasskeys,
  openApp,
  test,
  tiles,
} from './vault'

test.skip(!process.env.OBSCURA_LARGE, 'set OBSCURA_LARGE=1')

test('a gigabyte film: bounded memory, exact copy', async ({ page }) => {
  test.setTimeout(240_000)
  const film = expected.film.variants[2]
  if (!film) throw new Error('fixture')
  await createVault(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /Test this device/ }).click()
  await page.getByText('1.0 GB').click()
  await page.getByRole('button', { name: 'Start test' }).click()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible({ timeout: 90_000 })
  await enterPin(page)
  const steps = page.locator('[data-status]')
  await expect(steps.nth(4)).toHaveAttribute('data-status', /passed|failed/, { timeout: 150_000 })
  const report = await page.evaluate(() => localStorage.getItem('obscura.device-test') ?? '{}')
  console.log(test.info().project.name, report)
  await expect(steps.nth(4)).toHaveAttribute('data-status', 'passed')

  // After the unlock the test is the only sheet.
  await page.goBack()
  await page.getByRole('button', { name: /^Video, / }).click()
  await page.getByRole('button', { name: 'Save original' }).click()
  const saving = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Save original' }).last().click()
  const download = await saving
  const path = await download.path()
  await expect(page.getByText('Saved. Every byte matches the file you imported.')).toBeVisible()
  expect((await stat(path)).size).toBe(film.size)
  expect(await sha256Of(path)).toBe(film.sha256)
})

test('a gigabyte in a vault on this device only: backup and restore', async ({
  page,
  network,
  browser,
  browserName,
}, info) => {
  test.setTimeout(240_000)
  const film = expected.film.variants[2]
  if (!film) throw new Error('fixture')
  const phrase = await createVault(page, 'device')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /Test this device/ }).click()
  await page.getByText('1.0 GB').click()
  await page.getByRole('button', { name: 'Start test' }).click()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible({ timeout: 90_000 })
  await enterPin(page)
  const steps = page.locator('[data-status]')
  await expect(steps.nth(4)).toHaveAttribute('data-status', /passed|failed/, { timeout: 90_000 })
  console.log(
    info.project.name,
    await page.evaluate(() => localStorage.getItem('obscura.device-test') ?? '{}'),
  )
  await expect(steps.nth(4)).toHaveAttribute('data-status', 'passed')
  await page.goBack()

  await page.getByRole('button', { name: '2 items without a backup' }).click()
  await page.getByRole('button', { name: 'Back up everything' }).click()
  const saving = page.waitForEvent('download', { timeout: 60_000 })
  await page.getByRole('button', { name: 'Save part 1' }).click({ timeout: 60_000 })
  const path = info.outputPath('backup.tar')
  await (await saving).saveAs(path)
  await expect(page.getByRole('button', { name: 'Save part 1' })).toHaveText('Save again')
  await page.getByLabel('Backup files').setInputFiles(path)
  await expect(page.getByText('Everything is backed up.')).toBeVisible({ timeout: 60_000 })
  await page.close()

  const context = await browser.newContext({ baseURL: network.url })
  const second = await context.newPage()
  await install(second)
  await installPasskeys(second, context, browserName)
  await openApp(second)
  await second.getByRole('button', { name: 'I have a recovery phrase' }).click()
  await second.getByLabel('Backup files').setInputFiles(path)
  await second.getByLabel(/All 24 words/).fill(phrase)
  await second.getByRole('button', { name: 'Continue' }).click()
  await choosePin(second)
  await addPasskey(second)
  await expect(second.getByText('2 items restored.')).toBeVisible({ timeout: 90_000 })
  await second.goBack()
  await expect(tiles(second)).toHaveCount(2)
  await second.getByRole('button', { name: /^Video, / }).click()
  await second.getByRole('button', { name: 'Save original' }).click()
  const exporting = second.waitForEvent('download')
  await second.getByRole('button', { name: 'Save original' }).last().click()
  const copy = await exporting
  expect(await sha256Of(await copy.path())).toBe(film.sha256)
  await context.close()
})
