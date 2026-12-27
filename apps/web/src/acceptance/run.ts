// The first milestone as an automated check on the device itself: import a
// photo and a large film, lock in the middle, unlock, resume, seek, export and
// compare. Only synthetic media and measurements are ever recorded here.
import type { BenchmarkReport } from '@obscura/sdk/bench'
import { isInstalled } from '../app/platform'
import { lock } from '../app/session'
import type { VaultSession } from '../app/vault-session'
import { codeOf, messageFor } from '../lib/messages'
import { Store } from '../lib/store'
import {
  expected,
  type FilmVariant,
  filmName,
  loadFilm,
  loadPhoto,
  PHOTO_NAME,
  readFrameNumber,
} from './synthetic'

export type StepId = 'photo' | 'interrupt' | 'resume' | 'playback' | 'export' | 'saved'
export type StepStatus = 'waiting' | 'running' | 'passed' | 'failed'

export interface StepResult {
  status: StepStatus
  /** One sentence for the person holding the phone. */
  note?: string
  values?: Record<string, number | string | boolean>
}

export interface TestReport {
  startedAt: string
  loops: number
  environment: Record<string, string | number | boolean>
  steps: Record<StepId, StepResult>
  benchmark?: BenchmarkReport
}

const STORAGE_KEY = 'obscura.device-test'
const LOCK_AT = 0.35
const SEEKS = 12
const STALL_MS = 100
/** A frame that takes longer than this to appear after a seek counts as wrong. */
const FRAME_MS = 3_000

/** Steps that come after the planned lock. Any other lock just repeats them. */
const afterLock = ['resume', 'playback', 'export'] as const

function load(): TestReport | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as TestReport | null
    // The app was closed during these.
    for (const id of afterLock) {
      if (saved?.steps[id].status === 'running') saved.steps[id] = { status: 'waiting' }
    }
    return saved ?? undefined
  } catch {
    return undefined
  }
}

export const report = new Store<TestReport | undefined>(load())
report.subscribe(() => {
  const value = report.get()
  if (value) localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
  else localStorage.removeItem(STORAGE_KEY)
})

export const variantOf = (loops: number): FilmVariant =>
  expected.film.variants.find((variant) => variant.loops === loops) ??
  (expected.film.variants[0] as FilmVariant)

/** The app locked during the test, as intended, and has to continue it. */
export const isInterrupted = (): boolean => {
  const steps = report.get()?.steps
  return (
    steps?.interrupt.status === 'passed' &&
    afterLock.some((id) => steps[id].status === 'waiting') &&
    afterLock.every((id) => steps[id].status !== 'failed')
  )
}

function set(id: StepId, result: StepResult): void {
  report.set((current) =>
    current ? { ...current, steps: { ...current.steps, [id]: result } } : current,
  )
}

async function step(id: StepId, run: () => Promise<StepResult>): Promise<void> {
  if (id !== 'saved' && report.get()?.steps[id].status === 'passed') return
  set(id, { status: 'running' })
  try {
    const result = await run()
    set(id, result)
    if (result.status === 'failed') throw new Error(id)
  } catch (error) {
    if (report.get()?.steps[id].status === 'running') {
      const repeat = codeOf(error) === 'locked' && afterLock.some((later) => later === id)
      set(id, repeat ? { status: 'waiting' } : { status: 'failed', note: messageFor(error) })
    }
    throw error
  }
}

const check = (passed: boolean, note: string, values: StepResult['values'] = {}): StepResult => ({
  status: passed ? 'passed' : 'failed',
  note,
  values,
})

export async function startTest(session: VaultSession, loops: number): Promise<void> {
  await removeTestMedia(session)
  const waiting: StepResult = { status: 'waiting' }
  report.set({
    startedAt: new Date().toISOString(),
    loops,
    environment: {
      userAgent: navigator.userAgent,
      installed: isInstalled,
      screen: `${screen.width}×${screen.height}@${devicePixelRatio}`,
      serviceWorker: navigator.serviceWorker?.controller !== null,
      crossOriginIsolated,
      wakeLock: 'wakeLock' in navigator,
    },
    steps: {
      photo: waiting,
      interrupt: waiting,
      resume: waiting,
      playback: waiting,
      export: waiting,
      saved: waiting,
    },
  })
  const variant = variantOf(loops)

  await step('photo', async () => {
    const file = await loadPhoto()
    const startedAt = performance.now()
    await importFile(session, file)
    return check(true, 'Encrypted and stored.', { milliseconds: elapsed(startedAt) })
  })

  await step('interrupt', async () => {
    const file = await loadFilm(variant)
    let sealSeconds = 0
    session.transfers.add([file])
    await until(session, () => {
      const entry = session.transfers.list.get().find(({ name }) => name === file.name)
      if (entry?.error) throw entry.error
      if (entry?.sealMs) sealSeconds = entry.sealMs / 1000
      return !entry || entry.uploadedBytes / entry.bytes >= LOCK_AT
    })
    const local = session.local.get()
    if (local) sealSeconds = (session.transfers.finished.get(file.name)?.sealMs ?? 0) / 1000
    const when = local ? '' : ` at ${LOCK_AT * 100}% of the upload`
    const result = check(true, `Encrypted, then locked${when}.`, {
      encryptedMegabytesPerSecond: round(variant.size / 1e6 / sealSeconds),
    })
    // Saved before locking, because nothing in this function runs afterwards.
    set('interrupt', result)
    lock('manual')
    return result
  })
}

export async function continueTest(session: VaultSession, video: HTMLVideoElement): Promise<void> {
  const variant = variantOf(report.get()?.loops ?? 0)
  const { vault } = session

  await step('resume', async () => {
    const name = filmName(variant)
    const { transfers } = session
    const stalls = watchFrames()
    await session.refresh()
    if (!itemNamed(session, name)) return check(false, 'The interrupted import is missing.')
    if (session.local.get()) return check(true, 'Still there after the unlock.', stalls())
    // Nobody chooses the film again: the upload goes on by itself.
    await finished(session, name)
    const upload = transfers.finished.get(name)
    if (!upload) return check(false, 'The upload did not go on after the unlock.')
    const { uploadedChunks, skippedChunks, uploadMs } = upload
    const chunks = uploadedChunks + skippedChunks
    const { peakBufferedBytes } = await vault.stats()
    return check(
      skippedChunks > 0 && uploadedChunks > 0,
      `Went on by itself. ${skippedChunks} of ${chunks} chunks were not sent again.`,
      {
        skippedChunks,
        uploadedChunks,
        seconds: round(uploadMs / 1000),
        megabytesPerSecond: round((variant.size * uploadedChunks) / chunks / 1000 / uploadMs),
        peakPipelineMegabytes: round(peakBufferedBytes / 1e6),
        ...stalls(),
      },
    )
  })

  await step('playback', () => testPlayback(session, variant, video))

  await step('export', async () => {
    const [photo, film] = [PHOTO_NAME, filmName(variant)].map((name) => itemNamed(session, name))
    if (!photo || !film) return check(false, 'A test item is missing.')
    const { blob } = await vault.read(photo.fileId)
    // Hashed again from the finished file, not taken from the vault's own check.
    const photoOk = (await vault.hashFile(blob)) === expected.photo.sha256
    const startedAt = performance.now()
    const filmOk = (await vault.verify(film.fileId)) === variant.sha256
    const seconds = elapsed(startedAt) / 1000
    const { peakBufferedBytes } = await vault.stats()
    return check(
      photoOk && filmOk,
      photoOk && filmOk ? 'Both originals match byte for byte.' : 'An original does not match.',
      {
        photoMatches: photoOk,
        filmMatches: filmOk,
        filmMegabytesPerSecond: round(variant.size / 1e6 / seconds),
        peakPipelineMegabytes: round(peakBufferedBytes / 1e6),
      },
    )
  })
}

/** Hashes a copy that was saved with the normal export and chosen again. */
export function checkSavedCopy(session: VaultSession, file: File): Promise<void> {
  return step('saved', async () => {
    const digest = await session.vault.hashFile(file)
    const known = [expected.photo, ...expected.film.variants]
    const matches = known.some((entry) => entry.sha256 === digest)
    return check(
      matches,
      matches
        ? 'The saved copy is identical to the original.'
        : 'The saved copy differs from the original.',
      { bytes: file.size },
    )
  })
}

export async function runBenchmark(session: VaultSession): Promise<void> {
  const benchmark = await session.vault.benchmark({}, session.vault.signal)
  report.set((current) => (current ? { ...current, benchmark } : current))
}

export async function removeTestMedia(session: VaultSession): Promise<void> {
  const names = new Set([PHOTO_NAME, ...expected.film.variants.map(filmName)])
  const { items, unfinished } = session.library.get()
  for (const { name, fileId } of items) if (names.has(name)) await session.remove(fileId)
  for (const { name, fileId } of unfinished) if (names.has(name)) await session.discard(fileId)
}

// ── Playback ─────────────────────────────────────────────────────────────────

async function testPlayback(
  session: VaultSession,
  variant: FilmVariant,
  video: HTMLVideoElement,
): Promise<StepResult> {
  const film = itemNamed(session, filmName(variant))
  if (!film) return check(false, 'The film is missing.')
  const { fps, framesPerLoop } = expected.film
  const frames = framesPerLoop * variant.loops
  const url = await session.vault.openStream(film.fileId, 'play')
  try {
    const startedAt = performance.now()
    const loaded = media(video, 'loadeddata')
    video.src = url
    void video.play().catch(() => {})
    await loaded
    const firstFrameMs = elapsed(startedAt)
    video.pause()

    const latencies: number[] = []
    let wrong = 0
    for (let at = 0; at < SEEKS; at++) {
      // Spread over the film, backwards and forwards, never near a round number.
      const target = Math.floor((((at * 7) % SEEKS) + 0.43) * (frames / SEEKS))
      const before = performance.now()
      const seeked = media(video, 'seeked')
      video.currentTime = (target + 0.5) / fps
      await seeked
      if (await frameShown(video, target % framesPerLoop, session.vault.signal)) {
        latencies.push(elapsed(before))
      } else {
        wrong++
      }
    }
    latencies.sort((a, b) => a - b)
    return check(
      wrong === 0,
      wrong
        ? `${wrong} of ${SEEKS} seeks did not show the right frame.`
        : `${SEEKS} seeks, each showing the right frame.`,
      {
        firstFrameMs,
        medianSeekMs: latencies[Math.floor(SEEKS / 2)] ?? 0,
        slowestSeekMs: latencies.at(-1) ?? 0,
      },
    )
  } finally {
    video.removeAttribute('src')
    video.load()
    await session.vault.closeStream(url).catch(() => {})
  }
}

function media(video: HTMLVideoElement, type: 'loadeddata' | 'seeked'): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = new AbortController()
    const { signal } = stop
    const settle = (run: () => void) => () => {
      stop.abort()
      clearTimeout(timer)
      run()
    }
    const timer = setTimeout(
      settle(() => reject(new Error('timeout'))),
      30_000,
    )
    video.addEventListener(type, settle(resolve), { signal })
    video.addEventListener(
      'error',
      settle(() => reject(new Error('media'))),
      { signal },
    )
  })
}

/**
 * `seeked` can fire before the new frame may be drawn, and a busy device takes
 * longer still. What counts is that the right frame comes, and how soon.
 */
async function frameShown(
  video: HTMLVideoElement,
  expectedFrame: number,
  locked: AbortSignal,
): Promise<boolean> {
  const { framesPerLoop } = expected.film
  const deadline = performance.now() + FRAME_MS
  while (performance.now() < deadline) {
    locked.throwIfAborted()
    await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20)))
    const shown = readFrameNumber(video)
    if (shown === null) continue
    const distance = Math.abs(shown - expectedFrame)
    if (Math.min(distance, framesPerLoop - distance) <= 1) return true
  }
  return false
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const elapsed = (since: number) => Math.round(performance.now() - since)
const round = (value: number) => Math.round(value * 10) / 10

const itemNamed = (session: VaultSession, name: string) =>
  session.library.get().items.find((item) => item.name === name)

async function importFile(session: VaultSession, file: File): Promise<void> {
  session.transfers.add([file])
  await finished(session, file.name)
}

async function finished(session: VaultSession, name: string): Promise<void> {
  await until(session, () => {
    const entry = session.transfers.list.get().find((transfer) => transfer.name === name)
    if (entry?.error) throw entry.error
    return !entry
  })
  await session.refresh()
}

/** Waits until a condition on the import queue holds, or the vault locks. */
function until(session: VaultSession, condition: () => boolean): Promise<void> {
  const { list } = session.transfers
  const { signal } = session.vault
  return new Promise((resolve, reject) => {
    const stop = () => {
      unsubscribe()
      signal.removeEventListener('abort', onLock)
    }
    const onLock = () => {
      stop()
      reject(signal.reason)
    }
    const test = () => {
      try {
        if (!condition()) return
        stop()
        resolve()
      } catch (error) {
        stop()
        reject(error)
      }
    }
    const unsubscribe = list.subscribe(test)
    signal.addEventListener('abort', onLock)
    test()
  })
}

/** Measures how long the interface went without drawing a frame. */
function watchFrames(): () => { longestStallMs: number; stalls: number } {
  let [last, longest, stalls, active] = [performance.now(), 0, 0, true]
  const tick = (now: number) => {
    const gap = now - last
    last = now
    longest = Math.max(longest, gap)
    if (gap > STALL_MS) stalls++
    if (active) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  return () => {
    active = false
    return { longestStallMs: Math.round(longest), stalls }
  }
}
