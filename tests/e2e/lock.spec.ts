// Locking has to remove everything, at once, and nothing may bring it back.
import type { Page } from '@playwright/test'
import type { Exchange } from '../support/network'
import {
  chooseFiles,
  createVault,
  enterPin,
  expect,
  fixture,
  setHidden,
  test,
  tiles,
  unlock,
} from './vault'

const isVaultCreation = ({ to, method, path }: Exchange) =>
  to === 'storage' && method === 'PUT' && path === '/vault'

/** Everything on the page that could still show or reach vault content. */
const remains = (page: Page) =>
  page.evaluate(() => ({
    text: document.body.textContent.includes('sea.jpg'),
    media: document.querySelectorAll('#app img, #app video').length,
    labels: document.querySelectorAll('[aria-label*="sea.jpg"]').length,
    dialogs: document.querySelectorAll('[role=dialog]').length,
  }))
const nothing = { text: false, media: 0, labels: 0, dialogs: 0 }

async function openPhoto(page: Page): Promise<string> {
  await createVault(page)
  await chooseFiles(page, fixture('sea'))
  await tiles(page).click()
  const photo = page.getByRole('img', { name: 'sea.jpg' })
  await expect(photo).toBeVisible()
  return (await photo.getAttribute('src')) as string
}

const canRead = (page: Page, url: string) =>
  page.evaluate(
    (target) =>
      new Promise<boolean>((resolve) => {
        const image = new Image()
        image.onload = () => resolve(true)
        image.onerror = () => resolve(false)
        image.src = target
      }),
    url,
  )

test('leaving the app covers the screen and locks in the same tick', async ({ page }) => {
  const url = await openPhoto(page)
  expect(await canRead(page, url)).toBe(true)
  const state = await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    // Read synchronously: the system may take its picture right now.
    return {
      covered: getComputedStyle(document.getElementById('cover') as Element).display,
      media: document.querySelectorAll('#app img, #app video').length,
      heading: document.querySelector('h1')?.textContent,
    }
  })
  expect(state).toEqual({ covered: 'grid', media: 0, heading: 'Enter PIN' })
  expect(await canRead(page, url)).toBe(false)
  await setHidden(page, false)
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  expect(await remains(page)).toEqual(nothing)

  // Back must not reopen the photo, before or after unlocking.
  await page.evaluate(() => history.forward())
  expect(await remains(page)).toEqual(nothing)
  await unlock(page)
  await expect(tiles(page)).toHaveCount(1)
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('a vault whose setup ends while the app is away stays closed', async ({ page, network }) => {
  network.holdAfter(0, isVaultCreation)
  const setup = createVault(page).catch(() => 'did not open')
  const finish = () => network.exchanges.find(isVaultCreation)
  await expect.poll(finish, { timeout: 20_000 }).toBeDefined()
  await setHidden(page, true)
  network.release()
  await expect.poll(() => finish()?.status).toBe(200)
  await expect(page.locator('h1')).toHaveText('Enter PIN')
  await setHidden(page, false)
  expect(await setup).toBe('did not open')
  await unlock(page)
})

test('leaving while the vault opens does not freeze the lock screen', async ({ page }) => {
  await createVault(page)
  await page.getByRole('button', { name: 'Lock now' }).click()
  // The moon opens for a quarter of a second before the library appears.
  await page.evaluate(() => {
    const real = window.setTimeout
    window.setTimeout = ((run: () => void, ms?: number) => {
      if (ms === 260) document.body.dataset.opening = ''
      return real(run, ms)
    }) as typeof setTimeout
  })
  await enterPin(page)
  await page.waitForSelector('[data-opening]', { state: 'attached' })
  await setHidden(page, true)
  await setHidden(page, false)
  await page.waitForTimeout(500)
  await expect(page.getByRole('heading', { name: 'Library' })).toHaveCount(0)
  await unlock(page)
})

test('a setup that never reached the storage can be started again', async ({ page, network }) => {
  network.holdAfter(0, isVaultCreation)
  const setup = createVault(page).catch(() => 'did not open')
  await expect.poll(() => network.exchanges.some(isVaultCreation), { timeout: 20_000 }).toBe(true)
  // The request dies with the page.
  network.missing = isVaultCreation
  await page.reload()
  expect(await setup).toBe('did not open')
  network.release()
  await expect(page.getByRole('button', { name: 'Create a vault' })).toBeVisible()
  network.missing = () => false
  await createVault(page)
})

test('no history entry from before a lock is left ahead or behind', async ({ page }) => {
  await openPhoto(page)
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // The closed viewer is now an entry ahead, whose picture a swipe would show.
  const before = await page.evaluate(() => history.length)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  await page.evaluate(() => {
    addEventListener('popstate', () => document.body.setAttribute('data-moved', ''))
  })
  await page.waitForTimeout(200)
  await page.evaluate(() => history.forward())
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => document.body.hasAttribute('data-moved'))).toBe(false)
  expect(await page.evaluate(() => history.length)).toBe(before)
  await unlock(page)
})

test('a locked vault sends nothing more', async ({ page, network }) => {
  await createVault(page)
  network.holdAfter(1)
  await chooseFiles(page, ['sea', 'dunes', 'arches', 'room'].map(fixture))
  await expect.poll(() => network.chunkUploads.length).toBeGreaterThan(1)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await page.waitForTimeout(300)
  const before = network.exchanges.filter(({ to }) => to === 'storage').length
  network.release()
  await page.waitForTimeout(1_500)
  expect(network.exchanges.filter(({ to }) => to === 'storage').length).toBe(before)
})

test('two minutes without a touch lock the vault', async ({ page }) => {
  await page.clock.install()
  await createVault(page)
  await page.clock.fastForward(115_000)
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
  await page.clock.fastForward(10_000)
  await expect(page.getByText('Locked after two minutes without activity.')).toBeVisible()
})

test('coming back to the page from another one shows only the lock screen', async ({ page }) => {
  await openPhoto(page)
  await page.goto('about:blank')
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  expect(await remains(page)).toEqual(nothing)
})

test('a lock during an import and an unlock in progress leaves nothing running', async ({
  page,
}) => {
  await createVault(page)
  await chooseFiles(page, ['sea', 'dunes', 'arches', 'room'].map(fixture))
  await page.getByRole('button', { name: 'Lock now' }).click()
  expect(await remains(page)).toEqual(nothing)
  // Lock again while the PIN is being checked: the late answer must be ignored.
  await enterPin(page)
  await setHidden(page, true)
  await setHidden(page, false)
  await page.waitForTimeout(1_500)
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Library' })).toHaveCount(0)
  await unlock(page)
})

test('repeated wrong PINs have to wait', async ({ page }) => {
  await createVault(page)
  await page.getByRole('button', { name: 'Lock now' }).click()
  for (let attempt = 1; attempt <= 4; attempt++) {
    await enterPin(page, '111222')
    await expect(page.getByRole('alert')).toContainText('Wrong PIN.')
    await expect(page.getByRole('button', { name: '1', exact: true })).toBeEnabled()
  }
  // The fifth failure starts the waiting times.
  await enterPin(page, '111222')
  await expect(page.getByRole('alert')).toContainText(/Try again in (1:00|0:5\d)/)
  await expect(page.getByRole('button', { name: '1', exact: true })).toBeDisabled()
  // Neither a restart nor the right PIN shortens that.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  await enterPin(page)
  await expect(page.getByRole('alert')).toContainText(/Try again in 0:\d\d/)
})

test('after the tenth wrong PIN only the recovery phrase helps', async ({ page }) => {
  await createVault(page)
  await page.getByRole('button', { name: 'Lock now' }).click()
  // Nine wrong PINs would take hours, so their count is put where it is kept.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const open = indexedDB.open('obscura')
        open.onsuccess = () => {
          const change = open.result.transaction('enrollment', 'readwrite')
          change.objectStore('enrollment').put({ failures: 9, lastMs: 0 }, 'attempts')
          change.oncomplete = () => {
            open.result.close()
            resolve()
          }
        }
      }),
  )
  await enterPin(page, '111222')
  await expect(page.getByRole('heading', { name: 'This device lost access' })).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'I have a recovery phrase' }).click()
  await expect(page.getByRole('heading', { name: 'Enter the storage key' })).toBeVisible()
})
