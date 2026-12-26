import type { Page } from '@playwright/test'
import {
  chooseFiles,
  createVault,
  expect,
  FILM_SECONDS,
  filmFile,
  fixture,
  setHidden,
  tapControl,
  test,
  tiles,
  touch,
} from './vault'

interface Placement {
  scale: number
  x: number
  y: number
}

/** Where the picture is, once it has stopped moving. */
async function placement(page: Page): Promise<Placement> {
  return page.evaluate(async () => {
    const picture = document.querySelector('[data-zoomable] > div') as Element
    const read = () => {
      const { a, e, f } = new DOMMatrix(getComputedStyle(picture).transform)
      return { scale: a, x: e, y: f }
    }
    for (let last = '', same = 0; same < 6; ) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      const now = JSON.stringify(read())
      same = now === last ? same + 1 : 0
      last = now
    }
    return read()
  })
}

async function openPhoto(page: Page) {
  await createVault(page)
  await chooseFiles(page, fixture('sea'))
  await tiles(page).click()
  await expect(page.getByRole('img', { name: 'sea.jpg' })).toBeVisible()
  await placement(page)
}

async function openFilm(page: Page, path: string) {
  await createVault(page)
  await chooseFiles(page, path)
  await tiles(page).click({ timeout: 40_000 })
  await expect.poll(() => film(page, 'readyState')).toBeGreaterThan(2)
  await placement(page)
}

const film = (page: Page, key: 'currentTime' | 'readyState' | 'loop' | 'paused') =>
  page.locator('#app video').evaluate((video, name) => (video as HTMLVideoElement)[name], key)

/** Hidden controls stay in the page but cannot be touched or focused. */
const unreachable = (page: Page, name: string) =>
  page.locator('[inert]').getByRole('button', { name })

const pinchOpen: [number, number, number, number][] = [
  [180, 430, 90, 430],
  [220, 430, 310, 430],
]

test('photos zoom under two fingers and never show an edge', async ({ page }) => {
  await openPhoto(page)
  await touch(page, pinchOpen)
  const zoomed = await placement(page)
  expect(zoomed.scale).toBeGreaterThan(3)
  // Pull far beyond the left edge: it has to come back to rest at the border.
  for (let pull = 0; pull < 4; pull++) await touch(page, [[60, 430, 390, 430]])
  const { width } = page.viewportSize() as { width: number }
  const edge = await placement(page)
  expect(edge.x).toBeCloseTo((width * (edge.scale - 1)) / 2, 0)
  // The photo is wide, so at this zoom it may move only a little vertically.
  expect(edge.scale).toBeCloseTo(zoomed.scale, 2)

  await page.mouse.dblclick(200, 430)
  expect(await placement(page)).toEqual({ scale: 1, x: 0, y: 0 })
  await page.mouse.dblclick(200, 430)
  expect((await placement(page)).scale).toBeGreaterThan(2)
  await touch(page, [
    [90, 430, 190, 430],
    [310, 430, 210, 430],
  ])
  expect(await placement(page)).toEqual({ scale: 1, x: 0, y: 0 })

  await touch(page, [[200, 400, 200, 620]])
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('a film loops, zooms, and scrubs finer the higher the finger is', async ({ page }, info) => {
  await openFilm(page, filmFile(info))
  expect(await film(page, 'loop')).toBe(true)
  if (await film(page, 'paused')) await page.getByRole('button', { name: 'Play' }).click()
  await page.locator('#app video').evaluate((video) => {
    ;(video as HTMLVideoElement).currentTime = 47.2
  })
  await expect.poll(() => film(page, 'currentTime'), { timeout: 20_000 }).toBeLessThan(20)
  expect(await film(page, 'paused')).toBe(false)
  // The controls have to leave first, or a fast machine never tests that a tap brings them back.
  await expect(unreachable(page, 'Pause')).toHaveCount(1)
  await tapControl(page, 'Pause')

  const { width } = page.viewportSize() as { width: number }
  const drag = async (rise: number) => {
    // Back to the start first, along the bottom.
    await page.mouse.move(width - 10, 600)
    await page.mouse.down()
    await page.mouse.move(width - 40, 600)
    await page.mouse.move(-width, 600, { steps: 4 })
    await page.mouse.up()
    await expect.poll(() => film(page, 'currentTime')).toBeLessThan(0.1)
    await page.mouse.move(100, 600)
    await page.mouse.down()
    await page.mouse.move(110, 600)
    await page.mouse.move(110, 600 - rise)
    await page.mouse.move(210, 600 - rise, { steps: 8 })
    const label = await page.getByText(/finer control|% speed/).innerText()
    await page.mouse.up()
    await expect(page.getByText(/finer control|% speed/)).toHaveCount(0)
    // Seeks run one at a time, so the last one may still be waiting.
    let time = 0
    await expect
      .poll(async () => {
        const before = time
        time = Number(await film(page, 'currentTime'))
        return time > 0.1 && time === before
      })
      .toBe(true)
    return { time, label }
  }
  const low = await drag(0)
  const high = await drag(240)
  // 100 to 110 pixels of a 402 pixel wide screen that stands for the film.
  expect(low.time).toBeGreaterThan((95 / width) * FILM_SECONDS)
  expect(low.time).toBeLessThan((115 / width) * FILM_SECONDS)
  expect(low.label).toBe('Slide up for finer control')
  expect(high.time).toBeLessThan(low.time / 3)
  expect(high.time).toBeGreaterThan(0.5)
  expect(high.label).toBe('16% speed')

  await touch(page, pinchOpen)
  expect((await placement(page)).scale).toBeGreaterThan(3)
})

test('a locked screen can only be left by holding the moon', async ({ page }) => {
  await openPhoto(page)
  const dialog = page.getByRole('dialog', { name: 'sea.jpg' })
  await page.getByRole('button', { name: 'Fullscreen' }).click()
  await expect(dialog).toHaveAttribute('data-mode', 'full')
  await expect(unreachable(page, 'Close')).toHaveCount(1)
  await page.getByRole('button', { name: 'Lock the screen' }).click()

  await touch(page, [[200, 300, 200, 700]])
  await page.keyboard.press('Escape')
  await page.goBack().catch(() => {})
  await page.evaluate(() => history.back())
  await page.waitForTimeout(300)
  await expect(dialog).toHaveAttribute('data-mode', 'locked')
  expect(await placement(page)).toEqual({ scale: 1, x: 0, y: 0 })

  const unlock = page.getByRole('button', { name: 'Hold to unlock' })
  // Controls fade after a while, and a tap brings them back.
  await expect(unreachable(page, 'Hold to unlock')).toHaveCount(1)
  await page.mouse.click(200, 300)
  await expect(unreachable(page, 'Hold to unlock')).toHaveCount(0)
  await unlock.click()
  await page.waitForTimeout(200)
  await expect(dialog).toHaveAttribute('data-mode', 'locked')
  const box = await unlock.boundingBox()
  if (!box) throw new Error('no unlock button')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await expect(dialog).toHaveAttribute('data-mode', 'full')
  await page.mouse.up()
  await touch(page, [[200, 300, 200, 600]])
  await expect(dialog).toHaveAttribute('data-mode', 'normal')

  // Locking the vault goes before everything else.
  await page.getByRole('button', { name: 'Fullscreen' }).click()
  await page.getByRole('button', { name: 'Lock the screen' }).click()
  await setHidden(page, true)
  await setHidden(page, false)
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

test('closing a film ends its stream', async ({ page, network }, info) => {
  await openFilm(page, filmFile(info))
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.waitForTimeout(500)
  const before = network.exchanges.length
  await page.waitForTimeout(1_500)
  expect(network.exchanges.length).toBe(before)
})
