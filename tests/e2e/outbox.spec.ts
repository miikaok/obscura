// The place where encrypted imports wait, in the browser's real database.
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type * as Module from '../../packages/sdk/src/outbox'
import { expect, test } from './vault'

declare const lib: typeof Module

test.beforeEach(async ({ page }) => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../../packages/sdk/src/outbox.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'lib',
  })
  await page.goto('/')
  await page.evaluate(`${bundle.outputFiles[0]?.text}; globalThis.lib = lib`)
})

const entry = {
  vaultId: 'vault',
  fileId: 'file',
  recordId: 'record',
  addedMs: 1,
  chunkCount: 1,
  partBytes: 10,
  draft: 'draft',
}

test('keeps parts only for entries that exist, and leaves nothing behind', async ({ page }) => {
  const seen = await page.evaluate(async (entry) => {
    const { browserOutbox: outbox } = lib
    // The page itself has another one, called `obscura`.
    const databases = async () =>
      (await indexedDB.databases()).map(({ name }) => name).filter((name) => name !== 'obscura')
    const outcome = (work: Promise<unknown>) =>
      work.then(
        () => 'done',
        (error) => error.code ?? error.name,
      )
    const log: unknown[] = []
    log.push(await outbox.entries(), await databases())
    log.push(await outcome(outbox.update(entry)))
    await outbox.write('file', 0, new Uint8Array([1]))
    log.push((await outbox.read('file', 0)) === undefined)
    await outbox.add(entry)
    await outbox.write('file', 0, new Uint8Array([1, 2]))
    await outbox.write('file', 'manifest', new Uint8Array([3]))
    await outbox.update({ ...entry, announced: true })
    log.push((await outbox.entries())[0]?.announced, [...((await outbox.read('file', 0)) ?? [])])
    await outbox.remove('file')
    log.push(await databases())

    // Once a worker was ended, the database stays until the app is next opened.
    lib.keepOutboxDatabase()
    await new Promise((go) => setTimeout(go, 50))
    await outbox.add(entry)
    await outbox.remove('file')
    log.push(await databases(), await outbox.entries())
    return log
  }, entry)
  expect(seen).toEqual([[], [], 'not_found', true, true, [1, 2], [], ['obscura-outbox'], []])
})

test('says when the device is full', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test set the quota.')
  const cdp = await page.context().newCDPSession(page)
  const origin = new URL(page.url()).origin
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 3_000_000 })
  const code = await page.evaluate(async (entry) => {
    const { browserOutbox: outbox } = lib
    await outbox.add(entry)
    const part = crypto.getRandomValues(new Uint8Array(65_536))
    const large = new Uint8Array(8_000_000)
    for (let at = 0; at < large.length; at += part.length) {
      large.set(part.subarray(0, large.length - at), at)
    }
    return outbox.write('file', 0, large).then(
      () => 'done',
      (error) => error.code ?? String(error),
    )
  }, entry)
  expect(code).toBe('device_full')
})
