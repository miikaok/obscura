// How controls respond to touch beyond their action: ticks and text selection.
// A tick itself can only be felt on an iPhone. This checks that the switches it
// needs are in place, survive a drag, and change nothing about the controls.
import {
  chooseFiles,
  createVault,
  enterStorageKey,
  expect,
  filmFile,
  inBucket,
  openApp,
  PIN,
  tapControl,
  test,
  tiles,
} from './vault'

test('ticks sit on a few controls and stay out of the way', async ({ page }, info) => {
  await createVault(page)
  // Nothing in the library ticks.
  const taps = page.locator('[data-haptic-trigger]')
  await expect(taps).toHaveCount(0)

  await chooseFiles(page, filmFile(info))
  await tiles(page).first().click()
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible({ timeout: 30_000 })
  await expect(taps).toHaveCount(0)

  const timeline = page.getByRole('slider', { name: 'Position' })
  const native = await page.evaluate(() => 'switch' in document.createElement('input'))
  if (native) {
    const layer = await timeline.locator('[data-haptic-drag]').elementHandle()
    const box = await timeline.boundingBox()
    if (!box) throw new Error('no timeline')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width + 200, box.y + box.height / 2, { steps: 12 })
    expect(await layer?.evaluate((element) => element.isConnected)).toBe(true)
    await page.mouse.up()
  }

  await tapControl(page, 'Fullscreen')
  await expect(taps).toHaveCount(1)
  await tapControl(page, 'Lock the screen')
  await expect(page.getByRole('button', { name: 'Hold to unlock' })).toBeVisible()
  await page.reload()

  // One digit per tap, although each key now holds a second control.
  await expect(taps).toHaveCount(10)
  await page.getByRole('button', { name: PIN.charAt(0), exact: true }).click()
  await expect(page.getByRole('status', { name: '1 of 6 digits entered' })).toBeVisible()
})

test('labels cannot be selected, a field can', async ({ page }) => {
  await openApp(page)
  const selected = async () => {
    await page
      .getByRole('heading')
      .first()
      .dblclick({ position: { x: 40, y: 20 } })
    return page.evaluate(() => String(getSelection()).trim())
  }
  expect(await selected()).toBe('')
  // Proves that the gesture above would select, if it were allowed.
  await page.evaluate(() => {
    for (const { style } of document.querySelectorAll<HTMLElement>(
      'html, body, body *:not(svg *)',
    )) {
      style.setProperty('-webkit-user-select', 'text')
      style.setProperty('user-select', 'text')
    }
  })
  expect(await selected()).toBe('Obscura')
  await page.reload()
  await page.getByRole('button', { name: 'I have a recovery phrase' }).click()
  await inBucket(page).click()
  await enterStorageKey(page)
  const field = page.getByLabel(/All 24 words/)
  await field.fill('abandon')
  await field.dblclick({ position: { x: 40, y: 30 } })
  const length = await field.evaluate((element) => {
    const { selectionStart, selectionEnd } = element as HTMLTextAreaElement
    return selectionEnd - selectionStart
  })
  expect(length).toBe('abandon'.length)
})
