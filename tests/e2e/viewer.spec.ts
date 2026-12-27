import type { Page } from '@playwright/test'
import {
  chooseFiles,
  createVault,
  expect,
  FILM_SECONDS,
  filmFile,
  fixture,
  reveal,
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
  await tapControl(page, 'Lock the screen')

  await touch(page, [[200, 300, 200, 700]])
  await page.keyboard.press('Escape')
  await page.goBack().catch(() => {})
  await page.evaluate(() => history.back())
  await page.waitForTimeout(300)
  await expect(dialog).toHaveAttribute('data-mode', 'locked')
  expect(await placement(page)).toEqual({ scale: 1, x: 0, y: 0 })

  // Controls fade after a while, and a tap brings them back.
  await expect(unreachable(page, 'Hold to unlock')).toHaveCount(1)
  await page.mouse.click(200, 300)
  await expect(unreachable(page, 'Hold to unlock')).toHaveCount(0)
  await tapControl(page, 'Hold to unlock')
  await page.waitForTimeout(200)
  await expect(dialog).toHaveAttribute('data-mode', 'locked')
  await holdMoon(page)
  await touch(page, [[200, 300, 200, 600]])
  await expect(dialog).toHaveAttribute('data-mode', 'normal')

  // Locking the vault goes before everything else.
  await page.getByRole('button', { name: 'Fullscreen' }).click()
  await tapControl(page, 'Lock the screen')
  await setHidden(page, true)
  await setHidden(page, false)
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

/** The curves of everything that moves or fades while `open` takes effect. */
const curvesDuring = (page: Page, open: string) =>
  page.evaluate(async (selector) => {
    document.querySelector<HTMLElement>(selector)?.click()
    const seen = new Set<string>()
    for (let frame = 0; frame < 12; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      for (const { effect } of document.getAnimations()) {
        const { target } = effect as KeyframeEffect
        if (target?.closest('[role="dialog"]')) seen.add(String(effect?.getTiming().easing))
      }
    }
    return [...seen]
  }, open)

test('a photo opens smoothly, however large it is', async ({ page }) => {
  await createVault(page)
  await chooseFiles(page, fixture('sea'))
  await expect(page.locator('#app li img')).toHaveCount(1)
  // Whether the picture still grew when the full photo came into the page.
  await page.evaluate(() => {
    const state = window as unknown as { arrivals: string[] }
    state.arrivals = []
    new MutationObserver(() => {
      const photo = document.querySelector('[data-zoomable] img[alt="sea.jpg"]')
      if (!photo || state.arrivals.length) return
      const grows = document
        .getAnimations()
        .some(({ effect }) => (effect as KeyframeEffect).target?.contains(photo))
      state.arrivals.push(grows ? 'too early' : 'after the opening')
    }).observe(document.body, { childList: true, subtree: true })
  })
  const curves = await curvesDuring(page, '#app li button')
  // WebKit moves a linear() curve, as springs have, on the busy main thread.
  expect(curves).toContain('cubic-bezier(0.22, 0.8, 0.24, 1)')
  expect(curves.filter((curve) => curve.startsWith('linear('))).toEqual([])
  const photo = page.getByRole('img', { name: 'sea.jpg' })
  await expect(photo).toHaveCSS('opacity', '1')
  expect(await page.evaluate(() => (window as unknown as { arrivals: string[] }).arrivals)).toEqual(
    ['after the opening'],
  )
  // The thumbnail underneath has gone.
  await expect(page.locator('[data-zoomable] img')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const sheet = await curvesDuring(page, 'button[aria-label="Settings"]')
  expect(sheet.filter((curve) => curve.startsWith('linear('))).toEqual([])
})

/** Everything that moves an unlocked picture. */
async function fiddle(page: Page) {
  await touch(page, [
    [90, 430, 190, 430],
    [310, 430, 210, 430],
  ])
  await touch(page, pinchOpen)
  await touch(page, [[100, 430, 300, 500]])
  await touch(page, [[200, 300, 200, 700]])
  await page.mouse.dblclick(200, 430)
  // Playwright has no wheel for a phone, but a trackpad on an iPad sends these.
  await page.locator('[data-zoomable]').evaluate((element) => {
    for (const init of [
      { deltaX: 60, deltaY: 60 },
      { deltaY: -200, ctrlKey: true },
    ]) {
      element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ...init }))
    }
  })
}

async function holdMoon(page: Page) {
  const box = await (await reveal(page, 'Hold to unlock')).boundingBox()
  if (!box) throw new Error('no unlock button')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await expect(page.getByRole('dialog')).toHaveAttribute('data-mode', 'full')
  await page.mouse.up()
}

test('a locked screen keeps the zoom and the position', async ({ page }) => {
  await openPhoto(page)
  await page.getByRole('button', { name: 'Fullscreen' }).click()
  await touch(page, pinchOpen)
  // Up to the left edge of the photo, which is further away on a wide screen.
  for (let pull = 0; pull < 4; pull++) await touch(page, [[60, 430, 390, 430]])
  const chosen = await placement(page)
  expect(chosen.scale).toBeGreaterThan(3)
  expect(chosen.x).toBeGreaterThan(20)
  await tapControl(page, 'Lock the screen')
  expect(await placement(page)).toEqual(chosen)
  await fiddle(page)
  expect(await placement(page)).toEqual(chosen)

  // Turning the phone keeps the same spot in view, and back again exactly.
  // A real full screen has a fixed size, so the browser has to leave it first.
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen())
  const { width, height } = page.viewportSize() as { width: number; height: number }
  await page.setViewportSize({ width: height, height: width })
  await expect.poll(async () => (await placement(page)).x).not.toBe(chosen.x)
  const turned = await placement(page)
  expect(turned.scale).toBeCloseTo(chosen.scale, 3)
  expect(turned.x / chosen.x).toBeGreaterThan(1)
  await page.setViewportSize({ width, height })
  await expect.poll(async () => (await placement(page)).x).toBeCloseTo(chosen.x, 1)

  await holdMoon(page)
  expect((await placement(page)).x).toBeCloseTo(chosen.x, 1)
  await touch(page, [[260, 430, 200, 430]])
  expect((await placement(page)).x).toBeLessThan(chosen.x - 20)
})

test('a locked screen keeps a film where it is', async ({ page }, info) => {
  await openFilm(page, filmFile(info))
  await tapControl(page, 'Fullscreen')
  await tapControl(page, 'Pause')
  const before = await film(page, 'currentTime')
  await tapControl(page, 'Lock the screen')
  await fiddle(page)
  await page.mouse.move(100, 600)
  await page.mouse.down()
  await page.mouse.move(300, 600, { steps: 5 })
  await expect(page.getByText(/finer control|% speed/)).toHaveCount(0)
  await page.mouse.up()
  expect(await placement(page)).toEqual({ scale: 1, x: 0, y: 0 })
  expect(await film(page, 'currentTime')).toBe(before)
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
