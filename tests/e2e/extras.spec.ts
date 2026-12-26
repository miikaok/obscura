// Not checks but material for the documentation. Run by name:
//   OBSCURA_EXTRAS=1 OBSCURA_URL=... npx playwright test extras
import {
  chooseFiles,
  createVault,
  enterPin,
  expect,
  filmFile,
  fixture,
  reveal,
  test,
  tiles,
  touch,
} from './vault'

test.skip(!process.env.OBSCURA_EXTRAS, 'set OBSCURA_EXTRAS=1')

test.use({ video: { mode: 'on', size: { width: 402, height: 874 } } })

test('tour', async ({ page }, info) => {
  const pause = (ms = 900) => page.waitForTimeout(ms)
  await createVault(page)
  await pause()
  await chooseFiles(page, ['sea', 'arches', 'stones', 'dunes', 'stairs', 'room'].map(fixture))
  await expect(tiles(page)).toHaveCount(6)
  await pause()
  await tiles(page).nth(2).click()
  await pause()
  await touch(page, [
    [180, 430, 110, 430],
    [220, 430, 290, 430],
  ])
  await pause()
  await touch(page, [[200, 430, 290, 400]])
  await pause()
  await page.mouse.dblclick(200, 430)
  await pause()
  await touch(page, [[200, 400, 200, 640]])
  await pause()

  await chooseFiles(page, filmFile(info))
  await expect(page.getByRole('button', { name: /^Video, / })).toBeVisible({ timeout: 40_000 })
  await pause()
  await page.getByRole('button', { name: /^Video, / }).click()
  await pause(2_500)
  const timeline = await page.getByRole('slider', { name: 'Position' }).boundingBox()
  if (!timeline) throw new Error('no timeline')
  const y = timeline.y + timeline.height / 2
  await page.mouse.move(60, y)
  await page.mouse.down()
  await page.mouse.move(240, y, { steps: 40 })
  await page.mouse.move(240, y - 260, { steps: 20 })
  await page.mouse.move(330, y - 260, { steps: 40 })
  await pause(500)
  await page.mouse.up()
  await pause()
  await (await reveal(page, 'Fullscreen')).click()
  await pause()
  await (await reveal(page, 'Lock the screen')).click()
  await pause()
  const box = await (await reveal(page, 'Hold to unlock')).boundingBox()
  if (!box) throw new Error('no moon')
  await page.mouse.move(box.x + box.width / 2, box.y + 30)
  await page.mouse.down()
  await expect(page.getByRole('button', { name: 'Leave fullscreen' })).toBeVisible()
  await page.mouse.up()
  await pause()
  await page.goBack()
  await pause()
  await page.getByRole('button', { name: 'Lock now' }).click()
  await pause(1_200)
  await enterPin(page)
  await expect(tiles(page)).toHaveCount(7)
  await pause(1_200)
  await page.close()
  await page.video()?.saveAs(`test-results/recordings/${info.project.name}.webm`)
})

test('benchmark', async ({ page }, info) => {
  test.setTimeout(180_000)
  await createVault(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /Test this device/ }).click()
  await page.getByText('71.7 MB').click()
  await page.getByRole('button', { name: 'Start test' }).click()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible({ timeout: 30_000 })
  await enterPin(page)
  await expect(page.locator('[data-status]').nth(4)).toHaveAttribute('data-status', 'passed', {
    timeout: 70_000,
  })
  await page.getByRole('button', { name: 'Run benchmark' }).click()
  const saved = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem('obscura.device-test') ?? '{}').benchmark)
  await expect.poll(saved, { timeout: 100_000 }).toBeTruthy()
  console.log('BENCH', info.project.name, JSON.stringify(await saved()))
})
