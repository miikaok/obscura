// Plays the investigator: stores the kinds of pictures people keep in a vault,
// then searches everything that is left behind for them. The debugger's heap
// snapshots cover memory, the profile folder covers the disk of the device, and
// OBSCURA_STATE covers the database and bucket of the server.
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CDPSession, chromium, devices, type Page, webkit } from '@playwright/test'
import { heldText } from '../support/heap'
import {
  chooseFiles,
  createVault,
  enterPin,
  expect,
  fixture,
  installPasskeys,
  PIN,
  settled,
  test,
  tiles,
  unlock,
} from './vault'

/** Each stands for a category and gets a name nobody should ever read. */
const kinds = {
  agreement: 'room',
  contract: 'stairs',
  'personal photo': 'dunes',
  'intimate photo': 'arches',
  'family picture': 'stones',
  'photo of a password': 'sea',
  'confidential paper': 'room',
} as const

interface Evidence {
  kind: string
  path: string
  needles: Map<string, Buffer>
}

/** A photo with its own secret text, coordinates and picture data. */
function plant(folder: string, kind: string, source: string): Evidence {
  const tag = randomBytes(12).toString('hex')
  const name = `${kind} ${tag}.jpg`
  const note = `written inside the ${kind} ${randomBytes(12).toString('hex')}`
  const original = readFileSync(fixture(source))
  const comment = Buffer.from(note)
  const segment = Buffer.concat([Buffer.from([0xff, 0xfe, 0, comment.length + 2]), comment])
  const file = Buffer.concat([original.subarray(0, 2), segment, original.subarray(2)])
  // Unique picture data as well: bytes after the end marker are kept.
  const tail = randomBytes(4096)
  const path = join(folder, name)
  writeFileSync(path, Buffer.concat([file, tail]))
  const needles = new Map([
    ['name', Buffer.from(tag)],
    ['name as UTF-16', Buffer.from(tag, 'utf16le')],
    ['name as base64', Buffer.from(Buffer.from(tag).toString('base64').slice(2, 28))],
    ['text inside', Buffer.from(note.slice(-24))],
    ['picture data', file.subarray(file.length >> 1, (file.length >> 1) + 32)],
    ['last bytes', tail.subarray(1000, 1032)],
  ])
  return { kind, path, needles }
}

function filesBelow(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

function search(folder: string, evidence: Map<string, Buffer>): string[] {
  const found: string[] = []
  for (const path of filesBelow(folder)) {
    let content: Buffer
    try {
      content = readFileSync(path)
    } catch {
      continue
    }
    for (const [label, needle] of evidence) {
      if (content.includes(needle)) found.push(`${label} in ${path.slice(folder.length)}`)
    }
  }
  return found
}

/** Child processes do not all carry the profile in their command line. */
function belongs(pid: string, profile: string): boolean {
  for (let at = pid, depth = 0; Number(at) > 1 && depth < 8; depth++) {
    try {
      const line = readFileSync(`/proc/${at}/cmdline`, 'utf8')
      if (line.includes(profile) && !line.includes('playwright/lib')) return true
      at = /^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${at}/status`, 'utf8'))?.[1] ?? '0'
    } catch {
      return false
    }
  }
  return false
}

/** Counts evidence in the memory of this test's browser. Needs Linux. */
function residue(profile: string, evidence: Map<string, Buffer>): Record<string, number> {
  const command = (pid: string) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    } catch {
      return ''
    }
  }
  const counts: Record<string, number> = {}
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    const line = command(pid)
    const role = /--type=([\w-]+)/.exec(line)?.[1] ?? 'browser'
    if (!belongs(pid, profile)) continue
    counts[`${role} processes`] = (counts[`${role} processes`] ?? 0) + 1
    try {
      const memory = openSync(`/proc/${pid}/mem`, 'r')
      for (const range of readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n')) {
        const [, from, to] = /^([0-9a-f]+)-([0-9a-f]+) rw/.exec(range) ?? []
        if (!from || !to) continue
        const start = Number.parseInt(from, 16)
        const size = Number.parseInt(to, 16) - start
        if (size > 1 << 30) continue
        const bytes = Buffer.alloc(size)
        try {
          readSync(memory, bytes, 0, size, start)
        } catch {
          continue
        }
        for (const [label, needle] of evidence) {
          if (!bytes.includes(needle)) continue
          const key = `${role}: ${label.replace(/^.*: /, '')}`
          counts[key] = (counts[key] ?? 0) + 1
        }
      }
      closeSync(memory)
    } catch (error) {
      counts[`${role}: ${(error as NodeJS.ErrnoException).code}`] = 1
    }
  }
  return counts
}

async function heapOf(session: CDPSession): Promise<Map<string, string>> {
  const parts: string[] = []
  session.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => parts.push(chunk))
  await session.send('HeapProfiler.enable')
  for (let round = 0; round < 3; round++) await session.send('HeapProfiler.collectGarbage')
  await session.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false })
  return heldText(parts.join(''))
}

test('a search of memory, disk and server finds none of it', async ({
  browserName,
  network,
  viewport,
}, info) => {
  test.setTimeout(150_000)
  const profile = mkdtempSync(join(tmpdir(), 'obscura-profile-'))
  const source = mkdtempSync(join(tmpdir(), 'obscura-source-'))
  const engine = browserName === 'webkit' ? webkit : chromium
  const context = await engine.launchPersistentContext(profile, {
    ...devices['iPhone 15'],
    viewport,
    baseURL: network.url,
  })
  try {
    const page = await context.newPage()
    await installPasskeys(page, context, browserName)
    const planted = Object.entries(kinds).map(([kind, name]) => plant(source, kind, name))
    const phrase = await createVault(page)
    // Most of them stay on this device, encrypted and waiting for their upload.
    network.holdAfter(2)
    await chooseFiles(
      page,
      planted.map(({ path }) => path),
    )
    await expect(tiles(page)).toHaveCount(planted.length, { timeout: 40_000 })
    await expect(page.locator('#app img')).toHaveCount(planted.length)
    // Look at every one of them, as their owner would.
    for (let index = 0; index < planted.length; index++) {
      await tiles(page).nth(index).click()
      await expect(page.getByRole('dialog').getByRole('img')).toBeVisible()
      await page.goBack()
      await expect(page.getByRole('dialog')).toHaveCount(0)
    }

    const evidence = new Map<string, Buffer>()
    for (const { kind, needles } of planted) {
      for (const [label, needle] of needles) evidence.set(`${kind}: ${label}`, needle)
    }
    const words = phrase.split(' ')
    evidence.set('recovery phrase', Buffer.from(words.slice(0, 4).join(' ')))
    evidence.set('recovery words', Buffer.from(words.slice(0, 4).join('","')))

    await test.step('disk, while uploads wait on this device', async () => {
      await expect(page.getByRole('button', { name: /not uploaded yet$/ })).not.toHaveCount(0)
      expect(search(profile, evidence)).toEqual([])
      const waiting = network.chunkUploads.at(-1)?.body.subarray(100, 132) as Buffer
      // Proves that the encrypted copies are where the search looks.
      expect(search(profile, new Map([['ciphertext', waiting]])).length).toBeGreaterThan(0)
    })
    await test.step('disk, while the vault is open', async () => {
      network.release()
      await settled(page)
      expect(search(profile, evidence)).toEqual([])
    })

    if (browserName === 'chromium') await memory(page, planted, phrase)
    else await page.getByRole('button', { name: 'Lock now' }).click()
    await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()

    // The tools above would also find nothing if the vault were simply empty.
    await unlock(page)
    await expect(tiles(page)).toHaveCount(planted.length)
    if (process.env.OBSCURA_RAW) {
      console.log('in raw memory while open', residue(profile, evidence))
      await page.getByRole('button', { name: 'Lock now' }).click()
      await page.waitForTimeout(1_500)
      // No assertion: browsers do not wipe memory that they release.
      console.log('left in raw memory after lock', residue(profile, evidence))
    }
    await context.close()

    await test.step('disk, after closing the browser', () => {
      expect(filesBelow(profile).length).toBeGreaterThan(5)
      expect(search(profile, evidence)).toEqual([])
    })
    await test.step('a full copy of the server', () => {
      const state = process.env.OBSCURA_STATE
      if (!state) return info.annotations.push({ type: 'skipped', description: 'OBSCURA_STATE' })
      const stored = [...network.exchanges].find(
        ({ method, path }) => method === 'PUT' && path.endsWith('/parts/0'),
      )
      if (!stored) throw new Error('no upload')
      // Proves that the search looks in the right place.
      const control = new Map([['ciphertext', stored.body.subarray(100, 132)]])
      expect(search(state, control).length).toBeGreaterThan(0)
      expect(search(state, evidence)).toEqual([])
    })
  } finally {
    await context.close().catch(() => {})
    rmSync(profile, { recursive: true, force: true })
    rmSync(source, { recursive: true, force: true })
  }
})

async function memory(page: Page, planted: Evidence[], phrase: string) {
  const session = await page.context().newCDPSession(page)
  const words = phrase.split(' ')
  const secrets = new Map<string, string>([
    ...planted.map(({ kind, path }) => [kind, path.split(' ').at(-1)?.slice(0, 24) ?? ''] as const),
    ['recovery phrase', words.slice(0, 4).join(' ')],
    ['recovery words', words.slice(0, 4).join('","')],
  ])
  const present = (heap: Map<string, string>) => {
    const found: string[] = []
    for (const [text, path] of heap) {
      for (const [label, secret] of secrets) {
        if (text.includes(secret)) found.push(`${label}, held by ${path}`)
      }
    }
    return found
  }

  await test.step('memory: the debugger can see names while the vault is open', async () => {
    expect(present(await heapOf(session)).length).toBeGreaterThanOrEqual(planted.length)
  })
  const urls = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLImageElement>('#app img')].map(({ src }) => src),
  )
  const workers = page.workers()
  expect(workers.length).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Lock now' }).click()
  await expect(page.getByRole('heading', { name: 'Enter PIN' })).toBeVisible()

  await test.step('memory: the page forgets everything on lock', async () => {
    await page.waitForTimeout(500)
    expect(present(await heapOf(session))).toEqual([])
    const dead = await page.evaluate(
      (all) =>
        Promise.all(
          all.map((url) =>
            fetch(url).then(
              () => false,
              () => true,
            ),
          ),
        ),
      urls,
    )
    expect(dead).toEqual(urls.map(() => true))
  })
  await test.step('memory: no worker outlives the lock', async () => {
    // A new one, without keys, may already wait for the next unlock.
    expect(page.workers().filter((worker) => workers.includes(worker))).toEqual([])
  })
  await test.step('memory: a rejected PIN is not kept', async () => {
    await enterPin(page, '907164')
    await expect(page.getByRole('alert')).toHaveText('Wrong PIN.')
    const heap = await heapOf(session)
    for (const pin of ['907164', PIN]) {
      expect([...heap].filter(([text]) => text.includes(pin))).toEqual([])
    }
  })
}
