// The first milestone: nothing is lost or altered, whatever interrupts it.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import {
  addPasskey,
  chooseFiles,
  choosePin,
  createVault,
  enterPin,
  expect,
  fixture,
  installPasskeys,
  openApp,
  test,
  tiles,
  unlock,
  waitForLibrary,
} from './vault'

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

/** Incompressible, larger than several chunks, and named like a camera file. */
const clip = (() => {
  const buffer = Buffer.alloc(26 * 1024 * 1024 + 4321)
  let state = 0x9e3779b9
  for (let at = 0; at < buffer.length - 4; at += 4) {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39
    buffer.writeInt32LE(state | 0, at)
  }
  return { name: 'IMG_4821.MOV', mimeType: 'video/quicktime', buffer }
})()

async function openTransfers(page: Page) {
  await page
    .getByRole('button', { name: /import/i })
    .filter({ hasText: /finish|stopped|Importing/ })
    .click()
  await expect(page.getByRole('dialog', { name: 'Imports' })).toBeVisible()
}

async function exportedDigest(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Save original' }).click()
  await expect(page.getByText('Identical to the file you imported.')).toBeVisible()
  const text = await page.getByText(/^SHA-256 /).innerText()
  return text.replace('SHA-256 ', '').trim()
}

test('the device test passes: lock halfway, resume, seek, export', async ({ page }, info) => {
  await createVault(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /Test this device/ }).click()
  await page.getByText('71.7 MB').click()
  await page.getByRole('button', { name: 'Start test' }).click()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible({ timeout: 30_000 })
  await enterPin(page)
  const steps = page.getByRole('dialog', { name: 'Test this device' }).locator('[data-status]')
  const read = () => steps.evaluateAll((all) => all.map((step) => step.getAttribute('data-status')))
  // A failed step ends the test, so waiting for the last one alone would hide it.
  await expect
    .poll(async () => (await read()).includes('failed') || (await read())[4] === 'passed', {
      timeout: 70_000,
    })
    .toBe(true)
  const report = await page.evaluate(() => localStorage.getItem('obscura.device-test'))
  await info.attach('report', { body: report ?? '', contentType: 'application/json' })
  console.log(info.project.name, report)
  expect(await read(), report ?? '').toEqual([
    'passed',
    'passed',
    'passed',
    'passed',
    'passed',
    'waiting',
  ])
})

test('an import survives a crash and continues with the same file only', async ({
  page,
  network,
}) => {
  await createVault(page)
  network.holdAfter(4)
  await chooseFiles(page, clip)
  await expect.poll(() => network.chunkUploads.length).toBeGreaterThan(4)
  // A reload ends the page and its worker without any chance to clean up.
  await page.reload()
  network.release()
  await unlock(page)

  await openTransfers(page)
  const pick = page.getByLabel(`Original of ${clip.name}`)
  const altered = Buffer.from(clip.buffer)
  altered[1000] = (altered[1000] as number) ^ 1
  await pick.setInputFiles({ ...clip, buffer: altered })
  await expect(page.getByRole('alert')).toContainText('This is not the same file')
  await page.getByRole('button', { name: `Cancel importing ${clip.name}` }).click()
  await expect(page.getByText('Everything is imported.')).toBeVisible()
})

test('an interrupted import resumes and exports the same bytes', async ({ page, network }) => {
  await createVault(page)
  network.holdAfter(4)
  await chooseFiles(page, clip)
  await expect.poll(() => network.chunkUploads.length).toBeGreaterThan(4)
  await page.reload()
  network.release()
  await unlock(page)

  const before = network.chunkUploads.length
  await openTransfers(page)
  await page.getByLabel(`Original of ${clip.name}`).setInputFiles(clip)
  await expect(page.getByText('Everything is imported.')).toBeVisible()
  // Seven chunks in all; four were stored before the crash.
  expect(network.chunkUploads.length - before).toBe(3)
  await page.goBack()
  await tiles(page).click()
  expect(await exportedDigest(page)).toBe(sha256(clip.buffer))
})

test('a part of the app that does not load gets a second try', async ({
  page,
  network,
  observed,
}) => {
  network.missing = ({ path }) => path.includes('vault-worker')
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Obscura did not start' })).toBeVisible()
  // WebKit describes the missing file in its console.
  observed.problems.length = 0
  network.missing = () => false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('button', { name: 'Create a vault' })).toBeVisible()
})

test('an import waits out a lost connection', async ({ page, network }) => {
  await createVault(page)
  network.holdAfter(2)
  await chooseFiles(page, clip)
  await expect.poll(() => network.chunkUploads.length).toBeGreaterThan(2)
  network.setOnline(false)
  network.release()
  await page.waitForTimeout(1_500)
  await expect(tiles(page)).toHaveCount(0)
  network.setOnline(true)
  await expect(tiles(page)).toHaveCount(1, { timeout: 40_000 })
  await tiles(page).click()
  expect(await exportedDigest(page)).toBe(sha256(clip.buffer))
})

test('the recovery phrase opens the vault on another device and evicts the first', async ({
  page,
  context,
  browserName,
  network,
}) => {
  const phrase = await createVault(page)
  await chooseFiles(page, fixture('sea'))
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: 'Lock now' }).click()

  // The same browser without its stored enrollment is a new device.
  const other = await context.browser()?.newContext({
    viewport: page.viewportSize(),
    baseURL: network.url,
  })
  if (!other) throw new Error('no browser')
  const second = await other.newPage()
  await installPasskeys(second, other, browserName)
  await openApp(second)
  await second.getByRole('button', { name: 'I have a recovery phrase' }).click()
  await second.getByLabel(/All 24 words/).fill(phrase.toUpperCase())
  await second.getByRole('button', { name: 'Continue' }).click()
  await second.getByRole('button', { name: 'Remove all other devices' }).click()
  await choosePin(second, '805213')
  await addPasskey(second)
  await waitForLibrary(second)
  await tiles(second).click()
  expect(await exportedDigest(second)).toBe(sha256(readFileSync(fixture('sea'))))
  await other.close()

  await page.reload()
  await expect(page.getByRole('heading', { name: 'This device lost access' })).toBeVisible()
})
