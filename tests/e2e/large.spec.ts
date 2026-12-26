// A film too large for one file object is saved as a stream. Run by name:
// it moves a gigabyte twice.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import expected from '../../apps/web/src/acceptance/synthetic.json' with { type: 'json' }
import { createVault, enterPin, expect, test } from './vault'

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
  const hash = createHash('sha256')
  for await (const part of createReadStream(path)) hash.update(part)
  expect(hash.digest('hex')).toBe(film.sha256)
})
