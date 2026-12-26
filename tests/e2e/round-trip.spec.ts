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
  holdEncryption,
  installPasskeys,
  openApp,
  settled,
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
    .getByRole('button', { name: /^(Encrypting|Uploading|Upload paused|\d+ imports?) / })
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

test('an item is ready before its upload, which survives a crash without the original', async ({
  page,
  network,
}) => {
  await createVault(page)
  network.holdAfter(4)
  await chooseFiles(page, clip)
  await expect.poll(() => network.chunkUploads.length).toBeGreaterThan(4)
  // Read from the encrypted copy on this device: the server has nothing to give.
  await expect(page.getByRole('button', { name: /not uploaded yet$/ })).toHaveCount(1)
  await tiles(page).click()
  expect(await exportedDigest(page)).toBe(sha256(clip.buffer))
  expect(network.exchanges.filter(({ path }) => /^\/api\/files/.test(path))).toEqual([])

  // A reload ends the page and its worker without any chance to clean up.
  await page.reload()
  network.release()
  const before = network.chunkUploads.length
  await unlock(page)
  await expect(tiles(page)).toHaveCount(1)
  await settled(page)
  // Seven chunks in all; four were stored before the crash.
  expect(network.chunkUploads.length - before).toBe(3)
  await tiles(page).click()
  expect(await exportedDigest(page)).toBe(sha256(clip.buffer))
  expect(network.exchanges.some(({ path }) => /^\/api\/files/.test(path))).toBe(true)
  // Nothing stays behind, not even an empty database.
  await expect
    .poll(() => page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name)))
    .toEqual(['obscura'])
})

test('files that were not encrypted before a crash are named and can be chosen again', async ({
  page,
  network,
}) => {
  await createVault(page)
  await holdEncryption(page)
  await chooseFiles(page, [fixture('sea'), fixture('dunes')])
  await openTransfers(page)
  await expect(page.getByText('Waiting', { exact: true })).toHaveCount(1)
  await page.reload()
  await unlock(page)
  await expect(tiles(page)).toHaveCount(0)
  expect(network.chunkUploads).toEqual([])

  await page.getByRole('button', { name: '2 imports to finish' }).click()
  const dialog = page.getByRole('dialog', { name: 'Imports' })
  await dialog.getByRole('listitem').filter({ hasText: 'dunes.jpg' }).getByText('Discard').click()
  await expect(dialog.getByText('dunes.jpg')).toHaveCount(0)
  await page.getByLabel('Original of sea.jpg').setInputFiles(fixture('sea'))
  await expect(page.getByText('Everything is in the vault.')).toBeVisible()
  await page.goBack()
  await tiles(page).click()
  expect(await exportedDigest(page)).toBe(sha256(readFileSync(fixture('sea'))))
})

test('the server cannot hide a file, or bring one back, without being noticed', async ({
  page,
  network,
}) => {
  type Records = { records: { id: string }[]; next: number | null }
  await createVault(page)
  await chooseFiles(page, [fixture('sea'), fixture('dunes')])
  await expect(tiles(page)).toHaveCount(2)
  await settled(page)
  let old = ''
  network.rewrite = ({ path }, body) => {
    if (path.startsWith('/api/records')) old = body
    return body
  }
  const relock = async () => {
    await page.getByRole('button', { name: 'Lock now' }).click()
    await unlock(page)
  }
  await relock()

  network.rewrite = ({ path }, body) => {
    if (!path.startsWith('/api/records')) return body
    const answer = JSON.parse(body) as Records
    return JSON.stringify({ ...answer, records: answer.records.slice(1) })
  }
  await relock()
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: /^One item you did not delete is missing/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Changed on the server' })
  await expect(dialog.getByRole('listitem')).toHaveCount(1)
  // It was a passing fault, and the server is honest again.
  network.rewrite = undefined
  await dialog.getByRole('button', { name: 'Check again' }).click()
  await expect(dialog.getByText('The server and this device agree.')).toBeVisible()
  await page.goBack()
  await expect(tiles(page)).toHaveCount(2)

  await tiles(page).first().click()
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).last().click()
  await expect(tiles(page)).toHaveCount(1)
  // A backup from before the deletion.
  network.rewrite = ({ path }, body) => (path.startsWith('/api/records') ? old : body)
  await relock()
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: /A deleted item is back/ }).click()
  await dialog.getByRole('button', { name: 'Accept what the server has' }).click()
  await expect(tiles(page)).toHaveCount(2)
  await relock()
  await expect(page.getByText(/back on the server/)).toHaveCount(0)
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

test('an upload waits out a lost connection', async ({ page, network }) => {
  await createVault(page)
  network.holdAfter(2)
  await chooseFiles(page, clip)
  await expect.poll(() => network.chunkUploads.length).toBeGreaterThan(2)
  network.setOnline(false)
  network.release()
  await page.waitForTimeout(1_500)
  const waiting = page.getByRole('button', { name: /not uploaded yet$/ })
  await expect(waiting).toHaveCount(1)
  network.setOnline(true)
  await expect(waiting).toHaveCount(0, { timeout: 40_000 })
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
  await settled(page)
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
