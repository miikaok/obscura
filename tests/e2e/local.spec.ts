// A vault that is kept on the device only, in the browser's real databases, and
// its backups as real files.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import type { Browser, Page } from '@playwright/test'
import {
  addPasskey,
  chooseFiles,
  choosePin,
  createVault,
  enterStorageKey,
  expect,
  fixture,
  inBucket,
  install,
  installPasskeys,
  onDevice,
  openApp,
  STORAGE_KEY,
  settled,
  tapControl,
  test,
  tiles,
  unlock,
  waitForLibrary,
} from './vault'

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

/** Prepares a backup, saves it, and returns where it is. */
async function backUp(page: Page, path: string, what = 'everything'): Promise<string> {
  await page.getByRole('button', { name: /without a backup$/ }).click()
  await page.getByRole('button', { name: `Back up ${what}` }).click()
  const saving = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Save the backup' }).click()
  const download = await saving
  expect(download.suggestedFilename()).toMatch(
    /^obscura-backup-\d{4}-\d\d-\d\d-\d{6}(-new-items)?\.tar$/,
  )
  await download.saveAs(path)
  return path
}

async function newPhone(browser: Browser, browserName: string, url: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: url })
  const page = await context.newPage()
  await install(page)
  await installPasskeys(page, context, browserName)
  return page
}

async function openBackup(page: Page, files: string[], phrase: string): Promise<void> {
  await openApp(page)
  await page.getByRole('button', { name: 'I have a recovery phrase' }).click()
  await page.getByLabel('Backup files').setInputFiles(files)
  await page.getByLabel(/All 24 words/).fill(phrase)
  await page.getByRole('button', { name: 'Continue' }).click()
}

/** Loses the enrollment, as after ten wrong PINs, but nothing else. */
const loseEnrollment = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('obscura')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const change = open.result.transaction('enrollment', 'readwrite')
          change.objectStore('enrollment').delete('current')
          change.oncomplete = () => {
            open.result.close()
            resolve()
          }
        }
      }),
  )

test('nothing leaves the device, and a backup opens on a new one', async ({
  page,
  network,
  browser,
  browserName,
}, info) => {
  const phrase = await createVault(page, 'device')
  await chooseFiles(page, ['sea', 'room'].map(fixture))
  await expect(tiles(page)).toHaveCount(2)
  await expect(page.getByRole('button', { name: /not uploaded yet/ })).toHaveCount(0)
  const file = await backUp(page, info.outputPath('backup.tar'))

  // Any tar program reads it, and finds only what a storage would see.
  const names = execFileSync('tar', ['-tf', file], { encoding: 'utf8' }).trim().split('\n')
  expect(names[0]).toBe('vault')
  expect(names[1]).toMatch(/^[\w-]{22}\/backup\/[\w-]{22}\/2\/1-of-1$/)
  for (const name of names.slice(2)) {
    expect(name).toMatch(
      /^[\w-]{22}\/(records\/[\w-]{22}\.1|files\/[\w-]{22}\/(\d{5}|manifest|thumbnail))$/,
    )
  }
  expect(readFileSync(file).includes('sea.jpg')).toBe(false)

  // A damaged copy does not count as a backup.
  const damaged = info.outputPath('damaged.tar')
  copyFileSync(file, damaged)
  truncateSync(damaged, 200_000)
  await page.getByLabel('Backup files').setInputFiles(damaged)
  await expect(page.getByRole('alert')).toContainText('Do not rely on these files')
  await page.getByLabel('Backup files').setInputFiles(file)
  await expect(page.getByText('Everything is backed up.')).toBeVisible()
  // Nor later, only because a good one was checked before.
  await page.getByLabel('Backup files').setInputFiles(damaged)
  await expect(page.getByRole('alert')).toContainText('ends too early')
  await expect(page.getByText('Everything is backed up.', { exact: true })).toBeHidden()
  await page.goBack()
  await expect(page.getByRole('button', { name: /without a backup$/ })).toBeHidden()

  await page.getByRole('button', { name: 'Lock now' }).click()
  await unlock(page)
  await expect(tiles(page)).toHaveCount(2)
  await expect(page.getByRole('button', { name: /without a backup$/ })).toBeHidden()

  const second = await newPhone(browser, browserName, network.url)
  const junk = info.outputPath('junk.tar')
  writeFileSync(junk, 'not a backup')
  await openBackup(second, [junk], phrase)
  await expect(second.getByRole('alert')).toHaveText(
    'This is not a backup of Obscura, or it is damaged.',
  )
  await openBackup(second, [file], phrase)
  await choosePin(second, '862540')
  await addPasskey(second)
  await expect(second.getByText('2 items restored.')).toBeVisible()
  await second.goBack()
  await second.getByRole('button', { name: /sea\.jpg$/ }).click()
  await second.getByRole('button', { name: 'Save original' }).click()
  await expect(second.getByText(/^SHA-256 /)).toHaveText(
    `SHA-256 ${sha256(readFileSync(fixture('sea')))}`,
  )
  await second.context().close()

  // Not even a question about where a storage would be.
  expect(network.exchanges.filter(({ to }) => to === 'storage')).toEqual([])
  expect(network.exchanges.filter(({ path }) => path === '/storage.json')).toEqual([])
})

test('the recovery phrase opens it again on the same device', async ({ page }) => {
  const phrase = await createVault(page, 'device')
  await chooseFiles(page, fixture('sea'))
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await loseEnrollment(page)

  await openApp(page)
  await page.getByRole('button', { name: 'Create a vault' }).click()
  await onDevice(page).click()
  await expect(page.getByRole('heading', { name: 'There is a vault on this device' })).toBeVisible()
  await page.getByRole('button', { name: 'Open it with the recovery phrase' }).click()
  await page.getByRole('button', { name: /^On this device/ }).click()
  await page.getByLabel(/All 24 words/).fill(phrase)
  await page.getByRole('button', { name: 'Continue' }).click()
  await choosePin(page, '862540')
  await addPasskey(page)
  await waitForLibrary(page)
  await expect(tiles(page)).toHaveCount(1)
  await expect(page.getByText('1 item without a backup')).toBeVisible()
})

test('a vault nobody can open is only replaced on request', async ({ page }) => {
  await createVault(page, 'device')
  await chooseFiles(page, fixture('sea'))
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await loseEnrollment(page)

  await openApp(page)
  await page.getByRole('button', { name: 'Create a vault' }).click()
  await inBucket(page).click()
  await page.getByRole('button', { name: 'Delete that vault' }).click()
  await page.getByRole('button', { name: 'Yes, delete all of it' }).click()
  await expect(page.getByRole('heading', { name: 'Where should the vault be?' })).toBeVisible()
  const left = await page.evaluate(async () =>
    (await indexedDB.databases()).map(({ name }) => name).filter((name) => name !== 'obscura'),
  )
  expect(left).toEqual([])
  await onDevice(page).click()
  await page.getByRole('button', { name: 'I will make backups' }).click()
  await expect(page.getByRole('heading', { name: 'Choose a PIN' })).toBeVisible()
})

test('a storage can be added later, without the originals', async ({ page, network }) => {
  await createVault(page, 'device')
  await chooseFiles(page, ['sea', 'room'].map(fixture))
  await expect(tiles(page)).toHaveCount(2)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /^Add a storage bucket/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Add a storage bucket' })
  await dialog.getByLabel('Access key ID').fill('wrong')
  await dialog.getByLabel('Secret access key').fill('wrong')
  await dialog.getByRole('button', { name: 'Use this key' }).click()
  await expect(dialog.getByRole('alert')).toContainText('did not accept this key')
  await fillKey(page)
  await expect(dialog).toBeHidden()
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await settled(page)
  await expect
    .poll(() => [...network.objects.keys()].filter((n) => n.endsWith('.1')))
    .toHaveLength(2)
  await expect(page.getByRole('button', { name: /without a backup$/ })).toBeHidden()
  await page.getByRole('button', { name: 'Lock now' }).click()
  await unlock(page)
  await expect(tiles(page)).toHaveCount(2)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

async function fillKey(page: Page): Promise<void> {
  await page.getByLabel('Access key ID').fill(STORAGE_KEY.id)
  await page.getByLabel('Secret access key').fill(STORAGE_KEY.secret)
  await page.getByRole('button', { name: 'Use this key' }).click()
}

test('Safari itself is not offered to keep the only copy', async ({ page }) => {
  await openApp(page)
  await page.getByRole('button', { name: 'Create a vault' }).click()
  await page.getByRole('button', { name: 'Continue in Safari instead' }).click()
  await expect(onDevice(page)).toBeDisabled()
  await expect(onDevice(page)).toContainText('Only in the Home Screen app')
  await inBucket(page).click()
  await enterStorageKey(page)
  await expect(page.getByRole('heading', { name: 'Choose a PIN' })).toBeVisible()
})

test('a backup of new items does not pass for all of them', async ({ page }, info) => {
  await createVault(page, 'device')
  await chooseFiles(page, fixture('sea'))
  await expect(tiles(page)).toHaveCount(1)
  const full = await backUp(page, info.outputPath('full.tar'))
  await page.getByLabel('Backup files').setInputFiles(full)
  await expect(page.getByText('Everything is backed up.')).toBeVisible()
  await page.goBack()
  await chooseFiles(page, fixture('room'))
  await expect(tiles(page)).toHaveCount(2)
  const fresh = await backUp(page, info.outputPath('new.tar'), '1 new item')
  await page.getByLabel('Backup files').setInputFiles(fresh)
  await expect(page.getByText(/The other one is in files you checked earlier/)).toBeVisible()
  await page.goBack()

  // Deleted and restored, it has a picture again.
  const tile = page.getByRole('button', { name: /sea\.jpg$/ })
  await expect(tile.locator('img')).toBeVisible()
  await tile.click()
  await tapControl(page, 'Delete')
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).last().click()
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /^Restore a backup/ }).click()
  await page.getByLabel('Backup files').setInputFiles([full, fresh])
  await expect(page.getByText('1 item was left out', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Restore it as well' }).click()
  await expect(page.getByText('1 item restored.')).toBeVisible()
  await page.goBack()
  await page.goBack()
  await expect(tiles(page)).toHaveCount(2)
  await expect(tile.locator('img')).toBeVisible()
})

test('no other vault takes the place of the one on the device', async ({
  page,
  network,
  browser,
  browserName,
}, info) => {
  const other = await newPhone(browser, browserName, network.url)
  const otherPhrase = await createVault(other, 'device')
  await chooseFiles(other, fixture('room'))
  await expect(tiles(other)).toHaveCount(1)
  const foreign = await backUp(other, info.outputPath('foreign.tar'))
  await other.context().close()

  const phrase = await createVault(page, 'device')
  await chooseFiles(page, fixture('sea'))
  await expect(tiles(page)).toHaveCount(1)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await loseEnrollment(page)
  await openBackup(page, [foreign], otherPhrase)
  await expect(page.getByRole('heading', { name: 'There is a vault on this device' })).toBeVisible()
  await page.getByRole('button', { name: 'Open it with the recovery phrase' }).click()
  await page.getByLabel(/All 24 words/).fill(phrase)
  await page.getByRole('button', { name: 'Continue' }).click()
  await choosePin(page)

  // One that another window has created in the meantime.
  const plant = (planted: boolean) => page.evaluate(swapHeader, planted)
  await plant(true)
  await page.getByRole('button', { name: 'Create passkey' }).click()
  const confirm = page.getByRole('button', { name: 'Confirm with passkey' })
  const refused = page.getByText('This device already holds another vault.', { exact: false })
  await expect(confirm.or(refused)).toBeVisible()
  if (await confirm.isVisible()) await confirm.click()
  await expect(refused).toBeVisible()
  await plant(false)

  await openApp(page)
  await page.getByRole('button', { name: 'I have a recovery phrase' }).click()
  await page.getByRole('button', { name: /^On this device/ }).click()
  await page.getByLabel(/All 24 words/).fill(phrase)
  await page.getByRole('button', { name: 'Continue' }).click()
  await choosePin(page)
  await addPasskey(page)
  await waitForLibrary(page)
  await expect(page.getByRole('button', { name: /sea\.jpg$/ })).toBeVisible()
})

test('uploads that never finished are not shut out by a new vault', async ({ page, network }) => {
  const phrase = await createVault(page)
  network.holdAfter(0)
  await chooseFiles(page, fixture('sea'))
  await expect(page.getByRole('button', { name: /not uploaded yet$/ })).toHaveCount(1)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await loseEnrollment(page)
  network.release()
  await openApp(page)
  await page.getByRole('button', { name: 'Create a vault' }).click()
  const inSafari = page.getByRole('button', { name: 'Continue in Safari instead' })
  if (await inSafari.isVisible()) await inSafari.click()
  await inBucket(page).click()
  await expect(page.getByRole('heading', { name: 'Some uploads never finished' })).toBeVisible()
  await expect(page.getByText(/^1 item of an earlier vault is still here/)).toBeVisible()
  await page.getByRole('button', { name: 'Open that vault' }).click()
  await page.getByRole('button', { name: /^In a storage bucket/ }).click()
  await enterStorageKey(page)
  await page.getByLabel(/All 24 words/).fill(phrase)
  await page.getByRole('button', { name: 'Continue' }).click()
  await choosePin(page)
  await addPasskey(page)
  await waitForLibrary(page)
  await settled(page)
  await expect(tiles(page)).toHaveCount(1)
})

/** Puts the header of another vault in place of this one's, and back again. */
function swapHeader(planted: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('obscura')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const change = open.result.transaction('enrollment', 'readwrite')
      const store = change.objectStore('enrollment')
      const from = store.get(planted ? 'header' : 'aside')
      from.onsuccess = () => {
        if (planted) store.put(from.result, 'aside')
        const vaultId = new Uint8Array(16)
        store.put(planted ? { ...from.result, vaultId } : from.result, 'header')
      }
      change.oncomplete = () => {
        open.result.close()
        resolve()
      }
    }
  })
}
