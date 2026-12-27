// Visits every screen, checks accessibility and saves a picture for review.
import { readFileSync, writeFileSync } from 'node:fs'
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import {
  addPasskey,
  answerCheck,
  chooseFiles,
  choosePin,
  createVault,
  enterPin,
  enterStorageKey,
  expect,
  filmFile,
  fixture,
  holdEncryption,
  inBucket,
  install,
  type Observed,
  onDevice,
  openApp,
  readPhrase,
  reveal,
  STORAGE_KEY,
  settled,
  tapControl,
  test,
  tiles,
  unlock,
  waitForLibrary,
} from './vault'

type Shoot = (name: string) => Promise<void>

/** Text that a long press would select, apart from fields and marked values. */
const selectable = (page: Page) =>
  page.evaluate(() =>
    [...document.body.querySelectorAll<HTMLElement>('*:not(input, textarea, .select-text)')]
      .filter((element) =>
        [...element.childNodes].some((n) => n.nodeType === 3 && n.nodeValue?.trim()),
      )
      .filter((element) => {
        const style = getComputedStyle(element)
        return (style.userSelect || style.getPropertyValue('-webkit-user-select')) !== 'none'
      })
      .filter((element) => !['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(element.tagName))
      .map((element) => element.textContent),
  )

/** Takes numbered pictures and checks each screen with axe. */
function photographer(page: Page, observed: Observed, project: string, prefix: string): Shoot {
  let number = 0
  return async (name) => {
    // Let entrances finish.
    await page.waitForTimeout(500)
    const file = `${prefix}${String(++number).padStart(2, '0')}-${name}.png`
    const before = observed.problems.length
    await page.screenshot({ path: `docs/screens/${project}/${file}` })
    // To take a picture, Playwright adds a style element, which the CSP refuses.
    const added = observed.problems.splice(before)
    observed.problems.push(...added.filter((text) => !text.includes('Refused to apply a style')))
    const { violations } = await new AxeBuilder({ page }).analyze()
    const found = violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`)
    expect.soft(found, name).toEqual([])
    expect.soft(await selectable(page), name).toEqual([])
  }
}

test('every screen', async ({ page, observed, network }, info) => {
  const shoot = photographer(page, observed, info.project.name, '')
  await openApp(page)
  await shoot('welcome')
  await page.getByRole('button', { name: 'Create a vault' }).click()
  const inSafari = page.getByRole('button', { name: 'Continue in Safari instead' })
  if (await inSafari.isVisible()) {
    await shoot('install')
    await inSafari.click()
  }
  await shoot('choose-place')
  await inBucket(page).click()
  await enterStorageKey(page, { ...STORAGE_KEY, secret: 'mistyped' })
  await expect(page.getByRole('alert')).toBeVisible()
  await shoot('storage-key-error')
  await enterStorageKey(page)
  await shoot('choose-pin')
  await choosePin(page)
  await shoot('recovery-phrase-hidden')
  const words = await readPhrase(page)
  await shoot('recovery-phrase')
  await page.getByRole('button', { name: 'I wrote them down' }).click()
  await shoot('phrase-check')
  await answerCheck(page, words)
  await shoot('passkey')
  await addPasskey(page)
  await waitForLibrary(page)
  await shoot('empty')

  const names = ['room', 'stairs', 'dunes', 'arches', 'stones', 'sea']
  network.holdAfter(6)
  await chooseFiles(page, [...names, ...names, 'dunes', 'sea'].map(fixture))
  await expect(tiles(page)).toHaveCount(14)
  await expect(page.getByText(/^Uploading \d+ items$/)).toBeVisible()
  await expect(page.locator('#app li img')).toHaveCount(14)
  await shoot('uploading')
  network.release()
  await settled(page)
  await shoot('library')

  await tiles(page).nth(3).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByRole('dialog').getByRole('img')).toBeVisible()
  await shoot('viewer')
  await page.getByRole('button', { name: 'Save original' }).click()
  await expect(page.getByText('Identical to the file you imported.')).toBeVisible()
  await shoot('save-original')
  await page.goBack()
  await page.getByRole('button', { name: 'Delete' }).click()
  await shoot('delete')
  await page.getByRole('button', { name: 'Keep' }).click()
  await page.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByText(/used$/)).toBeVisible()
  await shoot('settings')
  await page.getByRole('button', { name: /^Replace the storage key/ }).click()
  await shoot('replace-storage-key')
  await page.goBack()
  await page.getByRole('button', { name: /Test this device/ }).click()
  await shoot('device-test')
  await page.goBack()
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: 'Lock now' }).click()
  await shoot('locked')
  for (const digit of '111222') {
    await page.getByRole('button', { name: digit, exact: true }).click()
  }
  await expect(page.getByRole('alert')).toHaveText('Wrong PIN.')
  await shoot('wrong-pin')
  await page.getByRole('button', { name: 'Recover' }).click()
  await shoot('find-vault')
  await inBucket(page).click()
  await shoot('recover-storage-key')
  await enterStorageKey(page)
  await page.getByLabel(/All 24 words/).fill('abandon ability able')
  await shoot('recover')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await unlock(page)
})

test('difficult states', async ({ page, observed, network }, info) => {
  const shoot = photographer(page, observed, info.project.name, 'x')
  const path = filmFile(info)

  await createVault(page)
  network.holdAfter(6)
  await chooseFiles(page, path)
  await expect.poll(() => network.chunkUploads.length).toBeGreaterThan(6)
  await page.getByRole('button', { name: /Uploading 1 item/ }).click()
  await holdEncryption(page)
  await page.goBack()
  await chooseFiles(page, fixture('sea'))
  await page.getByRole('button', { name: /Encrypting 1 item/ }).click()
  await shoot('import-running')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  await enterPin(page)
  await page.getByRole('button', { name: /Uploading 1 item/ }).click()
  await shoot('import-interrupted')
  network.release()
  await page.getByLabel('Original of sea.jpg').setInputFiles(fixture('sea'))
  await expect(page.getByText('Everything is in the vault.')).toBeVisible({ timeout: 30_000 })
  await page.goBack()
  await chooseFiles(page, ['arches', 'stones', 'dunes', 'stairs'].map(fixture))
  await expect(tiles(page)).toHaveCount(6)
  await settled(page)

  network.rewrite = ({ path }, body) =>
    path.startsWith('?') ? body.replace(/<Contents>.*<\/Contents>/s, '') : body
  await page.getByRole('button', { name: 'Lock now' }).click()
  await unlock(page)
  await shoot('missing')
  await page.getByRole('button', { name: /^6 items you did not delete are missing/ }).click()
  await shoot('changed-in-the-storage')
  network.rewrite = undefined
  await page.getByRole('button', { name: 'Check again' }).click()
  await expect(page.getByText('The storage and this device agree.')).toBeVisible()
  await page.goBack()
  await expect(tiles(page)).toHaveCount(6)

  await page.getByRole('button', { name: /^Video/ }).click()
  await expect
    .poll(() => page.locator('#app video').evaluate((video: HTMLVideoElement) => video.readyState))
    .toBeGreaterThan(2)
  await shoot('video')
  await tapControl(page, 'Fullscreen')
  await tapControl(page, 'Lock the screen')
  await shoot('screen-locked')
  const box = await (await reveal(page, 'Hold to unlock')).boundingBox()
  if (!box) throw new Error('no unlock button')
  await page.mouse.move(box.x + box.width / 2, box.y + 30)
  await page.mouse.down()
  await expect(page.getByRole('button', { name: 'Leave fullscreen' })).toBeVisible()
  await page.mouse.up()
  await page.goBack()

  // Closing the viewer gives the whole display back.
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true)
  const { width, height } = page.viewportSize() as { width: number; height: number }
  await page.setViewportSize({ width: height, height: width })
  await shoot('landscape-library')
  // The film was imported in the browser under test, thumbnail included.
  await expect(page.getByRole('button', { name: /^Video, / }).locator('img')).toBeVisible()
  await tiles(page).first().click()
  await shoot('landscape-photo')
  await page.goBack()
  await page.getByRole('button', { name: 'Lock now' }).click()
  for (const name of ['1', '0', 'Recover']) {
    await expect(page.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
  }
  await shoot('landscape-lock')
  await page.setViewportSize({ width, height })

  // The largest text size outside the accessibility range is 23 pt.
  await page.evaluate(() => document.documentElement.style.setProperty('font-size', '23px'))
  await shoot('large-text-lock')
  await enterPin(page)
  await expect(tiles(page)).toHaveCount(6)
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByText(/used$/)).toBeVisible()
  await shoot('large-text-settings')
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await page.evaluate(() => document.documentElement.style.removeProperty('font-size'))

  await page.getByRole('button', { name: 'Recover' }).click()
  await inBucket(page).click()
  await enterStorageKey(page)
  await page.getByLabel(/All 24 words/).fill('abandon ability able')
  await page.evaluate(() => document.documentElement.style.setProperty('--keyboard', '336px'))
  await shoot('keyboard')
})

test('a vault on this device only', async ({ page, observed }, info) => {
  const shoot = photographer(page, observed, info.project.name, 'd')
  await install(page)
  await openApp(page)
  await page.getByRole('button', { name: 'Create a vault' }).click()
  await shoot('choose-place')
  await onDevice(page).click()
  await shoot('only-copy')
  await page.getByRole('button', { name: 'I will make backups' }).click()
  await choosePin(page)
  const words = await readPhrase(page)
  await page.getByRole('button', { name: 'I wrote them down' }).click()
  await answerCheck(page, words)
  await addPasskey(page)
  await waitForLibrary(page)
  await shoot('empty')
  await chooseFiles(page, ['room', 'stairs', 'dunes', 'arches'].map(fixture))
  await expect(tiles(page)).toHaveCount(4)
  await expect(page.locator('#app li img')).toHaveCount(4)
  await shoot('library')
  await page.getByRole('button', { name: '4 items without a backup' }).click()
  await shoot('back-up')
  await page.getByRole('button', { name: 'Back up everything' }).click()
  const saving = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Save the backup' }).click()
  const file = await (await saving).path()
  await shoot('save-the-backup')
  await page.getByLabel('Backup files').setInputFiles(file)
  await expect(page.getByText('Everything is backed up.')).toBeVisible()
  await shoot('backed-up')
  const stub = info.outputPath('stub.tar')
  writeFileSync(stub, readFileSync(file).subarray(0, 300_000))
  await page.getByLabel('Backup files').setInputFiles(stub)
  await expect(page.getByRole('alert')).toContainText('Do not rely on these files')
  await shoot('bad-copy')
  await page.goBack()
  await chooseFiles(page, fixture('sea'))
  await page.getByRole('button', { name: '1 item without a backup' }).click()
  await shoot('back-up-new')
  await page.goBack()
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByText(/^1 item without a backup\. Last check/)).toBeVisible()
  await shoot('settings')
  await page.getByRole('button', { name: /^Add a storage bucket/ }).click()
  await shoot('add-storage')
  await page.goBack()
  await page.getByRole('button', { name: /^Restore a backup/ }).click()
  await page.getByLabel('Backup files').setInputFiles(file)
  await expect(page.getByText('Nothing was added.')).toBeVisible()
  await shoot('restored')
  await page.goBack()
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await page.getByRole('button', { name: 'Recover' }).click()
  await expect(page.getByRole('button', { name: /^On this device/ })).toBeVisible()
  await shoot('find-vault')
})

/**
 * The installed app on a large iPhone with small text. iOS blurs the page for
 * about 43 points below a status bar of 62, and rounds the corners.
 */
test('clear of the status bar and the edges', async ({ page, observed }, info) => {
  const shoot = photographer(page, observed, info.project.name, 'n')
  const clear = async (name: string) => {
    await shoot(name)
    expect.soft(await crowded(page), name).toEqual([])
  }
  const asInstalled = () =>
    page.evaluate(() => {
      document.documentElement.style.setProperty('--inset-top', '62px')
      document.documentElement.style.setProperty('font-size', '14px')
    })
  await createVault(page)
  await chooseFiles(page, ['room', 'stairs', 'dunes', 'arches', 'stones', 'sea'].map(fixture))
  await expect(tiles(page)).toHaveCount(6)
  await settled(page)
  await asInstalled()
  await clear('library')

  await tiles(page).nth(3).click()
  await expect(page.getByRole('dialog').getByRole('img')).toBeVisible()
  await clear('viewer')
  await page.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByText(/used$/)).toBeVisible()
  await clear('settings')
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await clear('locked')
  await page.getByRole('button', { name: 'Recover' }).click()
  await inBucket(page).click()
  await clear('storage-key')
})

/** Whatever can be read or pressed too close to an edge, or is too small to hit. */
const crowded = (page: Page) =>
  page.evaluate(() => {
    const root = document.querySelector('[role="dialog"]') ?? document.querySelector('#app')
    const found: string[] = []
    const check = (what: string, { top, left, right, width }: DOMRect) => {
      if (!width) return
      if (top < 62 + 43) found.push(`${what}: ${top} from the top`)
      if (left < 24) found.push(`${what}: ${left} from the left`)
      if (innerWidth - right < 24) found.push(`${what}: ${innerWidth - right} from the right`)
    }
    const text = document.createTreeWalker(root as Element, NodeFilter.SHOW_TEXT)
    while (text.nextNode()) {
      const range = document.createRange()
      range.selectNodeContents(text.currentNode)
      const parent = text.currentNode.parentElement
      if (text.currentNode.nodeValue?.trim() && !parent?.closest('li button, .sr-only')) {
        check(text.currentNode.nodeValue, range.getBoundingClientRect())
      }
    }
    for (const button of root?.querySelectorAll('button') ?? []) {
      const name = button.ariaLabel ?? button.textContent
      const { width, height } = button.getBoundingClientRect()
      if (button.closest('li')) continue
      if (width < 44 || height < 44) found.push(`${name}: only ${width} by ${height}`)
      for (const icon of button.querySelectorAll('svg')) check(name, icon.getBoundingClientRect())
    }
    return found
  })

test('the status bar takes the colour of the app', async ({ page }) => {
  await openApp(page)
  // iOS fills the bar only for a wide, fixed, opaque box at the very top, and
  // only if the icon was added without a style for the status bar.
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveCount(0)
  const bar = await page.locator('#status-bar').evaluate((element) => {
    const { position, backgroundColor, visibility, opacity, pointerEvents } =
      getComputedStyle(element)
    const { top, width, height } = element.getBoundingClientRect()
    return {
      style: [position, backgroundColor, visibility, opacity, pointerEvents],
      top,
      whole: width === innerWidth,
      tall: height > 10,
    }
  })
  expect(bar).toEqual({
    style: ['fixed', 'rgb(11, 11, 12)', 'visible', '1', 'none'],
    top: 0,
    whole: true,
    tall: true,
  })
})
