// Drives the app the way a person does.
import { readFileSync, writeFileSync } from 'node:fs'
import {
  type BrowserContext,
  test as base,
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test'
import { createSoftAuthenticator } from '../support/authenticator'
import { Network } from '../support/network'
import { S3 } from '../support/s3'

export const PIN = '493817'
export const STORAGE_KEY = {
  id: process.env.OBSCURA_STORAGE_KEY_ID ?? S3.accessKeyId,
  secret: process.env.OBSCURA_STORAGE_SECRET ?? S3.secretAccessKey,
}
export const fixture = (name: string) => `tests/fixtures/${name}.jpg`

export interface Observed {
  /** CSP violations, page errors and console errors. Tests expect none. */
  problems: string[]
}

export const test = base.extend<{ observed: Observed; network: Network }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the names from the pattern.
  network: async ({}, use) => {
    const network = await Network.start({ capBytes: 9_000_000_000 })
    await use(network)
    network.stop()
  },
  // Passkeys belong to one origin, so a real deployment is visited directly.
  baseURL: ({ network }, use) => use(process.env.OBSCURA_URL ?? network.url),
  observed: [
    async ({ context }, use) => {
      const observed: Observed = { problems: [] }
      context.on('page', (page) => watch(page, observed))
      await use(observed)
      expect(observed.problems).toEqual([])
    },
    { auto: true },
  ],
  page: async ({ context, browserName, observed: _ }, use) => {
    const page = await context.newPage()
    await installPasskeys(page, context, browserName)
    await use(page)
  },
})
export { expect }

function watch(page: Page, { problems }: Observed): void {
  page.on('pageerror', (error) => problems.push(`error: ${error.message}`))
  page.on('console', (message) => {
    const text = message.text()
    // Refused requests are logged by the browser itself, and some are intended.
    if (message.type() === 'error' && !text.startsWith('Failed to load resource')) {
      problems.push(`console: ${text}`)
    }
  })
}

/** Real WebAuthn with a virtual authenticator where the browser has one. */
export async function installPasskeys(page: Page, context: BrowserContext, browserName: string) {
  if (browserName === 'chromium') {
    const cdp = await context.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        ctap2Version: 'ctap2_1',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
        hasPrf: true,
      },
    })
    return
  }
  let saved = '[]'
  await page.exposeFunction('__savePasskeys', (state: string) => {
    saved = state
  })
  await page.exposeFunction('__loadPasskeys', () => saved)
  await page.addInitScript(`(() => {
    if (!isSecureContext) return
    const authenticator = (${createSoftAuthenticator.toString()})({ prfOnCreate: false })
    const ready = window.__loadPasskeys().then((state) => authenticator.load(state))
    const wrap = (run) => async ({ publicKey }) => {
      await ready
      const credential = await run(publicKey, location.origin)
      await window.__savePasskeys(await authenticator.dump())
      return credential
    }
    Object.defineProperty(navigator, 'credentials', {
      value: { create: wrap(authenticator.create), get: wrap(authenticator.get) },
    })
  })()`)
}

export async function enterPin(page: Page, pin = PIN): Promise<void> {
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click()
}

export async function openApp(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Create a vault' })).toBeVisible()
}

/** Makes the page believe that it was opened from the Home Screen. */
export const install = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true })
  })

export const inBucket = (page: Page) => page.getByRole('button', { name: /^In a storage bucket/ })
export const onDevice = (page: Page) => page.getByRole('button', { name: /^Only on this device/ })

/** Walks through the whole setup and returns the recovery phrase. */
export async function createVault(page: Page, place: 'storage' | 'device' = 'storage') {
  if (place === 'device') await install(page)
  await openApp(page)
  await page.getByRole('button', { name: 'Create a vault' }).click()
  const inSafari = page.getByRole('button', { name: 'Continue in Safari instead' })
  if (await inSafari.isVisible()) await inSafari.click()
  if (place === 'device') {
    await onDevice(page).click()
    await page.getByRole('button', { name: 'I will make backups' }).click()
  } else {
    await inBucket(page).click()
    await enterStorageKey(page)
  }
  await choosePin(page)
  const phrase = await readPhrase(page)
  await page.getByRole('button', { name: 'I wrote them down' }).click()
  await answerCheck(page, phrase)
  await addPasskey(page)
  await waitForLibrary(page)
  return phrase.join(' ')
}

export async function enterStorageKey(page: Page, { id, secret } = STORAGE_KEY): Promise<void> {
  await page.getByLabel('Access key ID').fill(id)
  await page.getByLabel('Secret access key').fill(secret)
  await page.getByRole('button', { name: 'Continue' }).click()
}

export async function choosePin(page: Page, pin = PIN): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Enter 6 digits' })).toBeVisible()
  await enterPin(page, pin)
  await expect(page.getByRole('heading', { name: 'Repeat the PIN' })).toBeVisible()
  await enterPin(page, pin)
}

export async function readPhrase(page: Page): Promise<string[]> {
  await page.getByRole('button', { name: 'Show the words' }).click()
  return page.locator('ol li span:last-child').allTextContents()
}

export async function answerCheck(page: Page, words: string[]): Promise<void> {
  for (let question = 0; question < 3; question++) {
    const text = await page.getByText(/Which word is number/).innerText()
    const word = words[Number(/\d+/.exec(text)?.[0]) - 1] as string
    await page.getByRole('button', { name: word, exact: true }).click()
    if (question < 2) await expect(page.getByText(text, { exact: true })).toBeHidden()
  }
}

export async function addPasskey(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Create passkey' }).click()
  const confirm = page.getByRole('button', { name: 'Confirm with passkey' })
  const library = page.getByRole('heading', { name: 'Library' })
  // Opens by itself in a vault that comes from a backup.
  const restoring = page.getByRole('dialog', { name: 'Restore a backup' })
  await expect(confirm.or(library).or(restoring)).toBeVisible()
  if (await confirm.isVisible()) await confirm.click()
}

export async function waitForLibrary(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
  await expect(page.getByText('Decrypting…')).toBeHidden()
}

export async function unlock(page: Page, pin = PIN): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()
  await enterPin(page, pin)
  await waitForLibrary(page)
}

type Files = Parameters<ReturnType<Page['locator']>['setInputFiles']>[0]
export const chooseFiles = (page: Page, files: Files) =>
  page.getByLabel('Choose photos and videos').setInputFiles(files)

export const tiles = (page: Page) => page.getByRole('button', { name: /^(Photo|Video), / })

/** Waits until everything that was imported is in the storage. */
export async function settled(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: /not uploaded yet$/ })).toHaveCount(0)
  await expect(page.getByText(/^(Encrypting|Uploading) \d+/)).toBeHidden()
}

/** Holds back the encryption of photos: the step before it never ends. */
export const holdEncryption = (page: Page) =>
  page.evaluate(() => {
    window.createImageBitmap = () => new Promise(() => {})
  })

/** Hides the page as iOS does when the user leaves the app. */
export async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((value) => {
    const state = value ? 'hidden' : 'visible'
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

export const FILM_SECONDS = 48
/** The synthetic film as a file. Playwright passes buffers only up to 50 MB. */
export function filmFile(info: TestInfo): string {
  const path = info.outputPath('IMG_0412.MOV')
  const parts = ['film-4.head', ...Array<string>(4).fill('film-body'), 'film-4.tail']
  writeFileSync(
    path,
    Buffer.concat(parts.map((name) => readFileSync(`apps/web/public/synthetic/${name}.bin`))),
  )
  return path
}

/** Moves several fingers along straight lines, as [from x, from y, to x, to y]. */
export async function touch(page: Page, fingers: [number, number, number, number][]) {
  await page.evaluate(async (lines) => {
    const target = document.querySelector('[data-zoomable]')
    if (!target) throw new Error('nothing to touch')
    // Browsers refuse to capture pointers that no hardware produced.
    target.setPointerCapture = () => {}
    const send = (type: string, step: number) => {
      for (const [index, [x0, y0, x1, y1]] of lines.entries()) {
        target.dispatchEvent(
          new PointerEvent(type, {
            pointerId: index + 10,
            pointerType: 'touch',
            isPrimary: index === 0,
            clientX: x0 + (x1 - x0) * step,
            clientY: y0 + (y1 - y0) * step,
            bubbles: true,
          }),
        )
      }
    }
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
    send('pointerdown', 0)
    for (let step = 1; step <= 12; step++) {
      send('pointermove', step / 12)
      await frame()
    }
    send('pointerup', 1)
  }, fingers)
}

/** The viewer's controls leave after a few seconds. A tap brings them back. */
export async function reveal(page: Page, name: string): Promise<Locator> {
  const button = page.getByRole('button', { name, exact: true })
  // Faded controls are transparent and inert, which Playwright still calls visible.
  const faded = page.locator('[inert]').getByRole('button', { name, exact: true })
  await expect(async () => {
    if (await faded.count()) await page.mouse.click(200, 300)
    await expect(faded).toHaveCount(0, { timeout: 1_000 })
    await expect(button).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
  return button
}

/** Reveals and taps in one go: the controls may hide again in between. */
export async function tapControl(page: Page, name: string): Promise<void> {
  await expect(async () => {
    // Not waiting for what follows: entering fullscreen can take a while, and a
    // tap that has landed must not be repeated.
    await (await reveal(page, name)).click({ timeout: 4_000, noWaitAfter: true })
  }).toPass({ timeout: 20_000 })
}
