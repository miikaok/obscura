// Locking has to remove everything, at once, and nothing may bring it back.
import type { Page } from '@playwright/test'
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
  network.holdAfter(0, ({ path }) => path === '/api/enroll/finish')
  const setup = createVault(page).catch(() => 'did not open')
  const finish = () => network.exchanges.find(({ path }) => path === '/api/enroll/finish')
  await expect.poll(finish, { timeout: 20_000 }).toBeDefined()
  await setHidden(page, true)
  network.release()
  await expect.poll(() => finish()?.status).toBe(200)
  await expect(page.locator('h1')).toHaveText('Enter PIN')
  await setHidden(page, false)
  expect(await setup).toBe('did not open')
  await unlock(page)
})

test('leaving while the vault opens does not freeze the lock screen', async ({ page, network }) => {
  await createVault(page)
  await page.getByRole('button', { name: 'Lock now' }).click()
  const opened = () =>
    network.exchanges.filter(({ path, status }) => path === '/api/unlock' && status === 200).length
  await enterPin(page)
  await expect.poll(opened, { intervals: [10] }).toBe(1)
  // The moon opens for a quarter of a second before the library appears.
  await setHidden(page, true)
  await setHidden(page, false)
  await page.waitForTimeout(500)
  await expect(page.getByRole('heading', { name: 'Library' })).toHaveCount(0)
  await unlock(page)
})

test('a setup that never reached the server can be started again', async ({ page, network }) => {
  network.missing = ({ path }) => path === '/api/enroll/finish'
  const setup = createVault(page).catch(() => 'did not open')
  const sent = () => network.exchanges.some(({ path }) => path === '/api/enroll/finish')
  await expect.poll(sent, { timeout: 20_000 }).toBe(true)
  await page.reload()
  expect(await setup).toBe('did not open')
  await expect(page.getByText(/The last setup did not finish/)).toBeVisible()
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

test('locking revokes the server session', async ({ page, request, network }) => {
  await createVault(page)
  await page.getByRole('button', { name: 'Lock now' }).click()
  const revoked = () => network.exchanges.find(({ method }) => method === 'DELETE')
  await expect.poll(() => revoked()?.headers.authorization).toMatch(/^Bearer /)
  const token = revoked()?.headers.authorization as string
  await expect
    .poll(async () =>
      (await request.get('/api/records', { headers: { authorization: token } })).status(),
    )
    .toBe(401)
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
})
