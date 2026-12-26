// The round trip against a real deployment and its real storage, which has to be
// empty: the test creates a vault there and removes everything again. Run by name:
//   OBSCURA_LIVE=1 OBSCURA_STORAGE_KEY_ID=... OBSCURA_STORAGE_SECRET=... \
//   OBSCURA_URL=https://... npx playwright test live --project=chromium
import { AwsClient } from 'aws4fetch'
import { createVault, enterPin, expect, STORAGE_KEY, test, tiles } from './vault'

test.skip(!process.env.OBSCURA_LIVE, 'set OBSCURA_LIVE=1')

/** What is in the bucket. A test must not find, or remove, anything of a person. */
async function openStorage() {
  const answer = await fetch(new URL('/storage.json', process.env.OBSCURA_URL))
  const { url, region } = (await answer.json()) as { url: string; region: string }
  const aws = new AwsClient({
    accessKeyId: STORAGE_KEY.id,
    secretAccessKey: STORAGE_KEY.secret,
    region,
    service: 's3',
  })
  const list = async () => {
    const response = await aws.fetch(`${url}?list-type=2`)
    if (!response.ok) throw new Error(`Listing the storage: ${response.status}`)
    const keys = (await response.text()).matchAll(/<Key>([^<]*)<\/Key>/g)
    return [...keys].map(([, key]) => key as string)
  }
  const clear = async () => {
    for (let keys = await list(); keys.length; keys = await list()) {
      for (const key of keys) await aws.fetch(`${url}/${key}`, { method: 'DELETE' })
    }
  }
  return { list, clear }
}

let clear: (() => Promise<void>) | undefined
test.beforeAll(async () => {
  const storage = await openStorage()
  expect(await storage.list(), 'the storage is in use').toEqual([])
  clear = storage.clear
})
test.afterAll(() => clear?.())

test('a deployed vault passes the device test and can be emptied', async ({
  page,
  observed,
}, info) => {
  test.setTimeout(300_000)
  await createVault(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /Test this device/ }).click()
  await page.getByText('71.7 MB').click()
  await page.getByRole('button', { name: 'Start test' }).click()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible({ timeout: 120_000 })
  await enterPin(page)
  const steps = page.locator('[data-status]')
  await expect(steps.nth(4)).toHaveAttribute('data-status', /passed|failed/, { timeout: 200_000 })
  console.log(
    info.project.name,
    await page.evaluate(() => localStorage.getItem('obscura.device-test')),
  )
  const statuses = await steps.evaluateAll((all) =>
    all.map((step) => step.getAttribute('data-status')),
  )
  // After the unlock the test is the only sheet.
  await page.goBack()
  // Behind a sheet that is still closing, the library counts as hidden.
  await expect(tiles(page)).toHaveCount(2)
  expect(observed.problems).toEqual([])
  for (let left = 2; left > 0; left--) {
    await tiles(page).first().click()
    await page.getByRole('button', { name: 'Delete', exact: true }).click()
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Delete', exact: true })
      .last()
      .click()
    await expect(tiles(page)).toHaveCount(left - 1)
  }
  await expect(page.getByText('Nothing in here yet')).toBeVisible()
  // The player may still be loading the film that is deleted under it.
  observed.problems = observed.problems.filter((text) => !text.endsWith('Error: stream'))
  expect(statuses.slice(0, 5)).toEqual(Array(5).fill('passed'))
})
