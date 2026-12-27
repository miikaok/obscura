// Owns the lock state. Everything that shows vault content hangs off the
// `unlocked` phase and is torn down, synchronously, when that phase ends.
import { type LockReason, ObscuraClient, type Vault } from '@obscura/sdk'
import { flushSync } from 'react-dom'
import { codeOf } from '../lib/messages'
import { Store } from '../lib/store'
import { dropLayers } from './layers'
import { VaultSession } from './vault-session'

export type Phase =
  | { name: 'starting' }
  /** A part of the app did not load, for example on a bad connection. */
  | { name: 'failed' }
  | { name: 'welcome' }
  | { name: 'create' }
  | { name: 'recover' }
  | { name: 'locked'; reason?: LockReason }
  | { name: 'unlocked'; session: VaultSession }

const INACTIVITY_MS = 2 * 60_000
/** Uploads and playback postpone the inactivity lock, but never beyond this. */
const MAX_UNTOUCHED_MS = 30 * 60_000
/** Setup may be left briefly, for example to look up the storage key. */
const MAX_SETUP_ABSENCE_MS = 5 * 60_000

export const phase = new Store<Phase>({ name: 'starting' })

export const client = new ObscuraClient({
  onProgress(progress) {
    const current = phase.get()
    if (current.name === 'unlocked') current.session.transfers.progress(progress)
  },
  onExported(result) {
    const current = phase.get()
    if (current.name === 'unlocked') current.session.exportChanged(result)
  },
  onLock: showLocked,
})

/** With a backup, for a vault that was set up from it and is still empty. */
export function openVault(vault: Vault, backup?: File[]): void {
  // The answer came after the app was left. Nobody is looking, so nobody gets
  // an open vault either.
  if (!isVisible()) {
    client.lock('background')
    phase.set({ name: 'locked', reason: 'background' })
    return
  }
  touch()
  phase.set({ name: 'unlocked', session: new VaultSession(vault, backup) })
}

function showLocked(reason: LockReason): void {
  const current = phase.get()
  if (current.name !== 'unlocked') return
  // Detach media first: an unmounted element may keep playing for a moment.
  for (const media of document.querySelectorAll('video')) {
    media.pause()
    media.removeAttribute('src')
    media.load()
  }
  for (const image of document.querySelectorAll('img')) image.removeAttribute('src')
  current.session.dispose()
  // flushSync, so the old screens are out of the document before we return.
  flushSync(() => {
    dropLayers()
    phase.set({ name: 'locked', reason })
  })
  // React keeps the props of the render before the current one. A second render
  // pushes the open vault out of there as well.
  flushSync(() => phase.set({ name: 'locked', reason }))
}

export function lock(reason: LockReason): void {
  cover()
  client.lock(reason)
  uncover()
}

// ── Cover ────────────────────────────────────────────────────────────────────

const root = document.documentElement
let systemSheetOpen = false

const isVisible = () => document.visibilityState === 'visible'
const cover = () => {
  root.dataset.covered = ''
}
const uncover = () => {
  if (isVisible()) delete root.dataset.covered
}

/** File pickers and share sheets take the focus without leaving the app. */
export function expectSystemSheet(): void {
  systemSheetOpen = true
}

// ── Automatic locking ────────────────────────────────────────────────────────

let touchedAt = Date.now()
let hiddenAt = 0
const touch = () => {
  touchedAt = Date.now()
}

function isBusy(): boolean {
  const current = phase.get()
  if (current.name !== 'unlocked') return false
  const playing = [...document.querySelectorAll('video')].some((video) => !video.paused)
  return playing || current.session.activity.busy
}

function onHidden(): void {
  hiddenAt = Date.now()
  // Before enrollment there is no vault to lock, and ending the worker would
  // throw away the recovery phrase that is being written down.
  const { name } = phase.get()
  if (name === 'create' || name === 'recover') cover()
  else lock('background')
}

function onVisible(): void {
  const { name } = phase.get()
  const settingUp = name === 'create' || name === 'recover'
  if (settingUp && Date.now() - hiddenAt > MAX_SETUP_ABSENCE_MS) location.reload()
  else uncover()
}

export function startLockPolicy(): void {
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove'] as const) {
    addEventListener(type, touch, { capture: true, passive: true })
  }
  // The system may take its app switcher picture right after these events, so
  // the cover goes up on the first hint and before any other work.
  addEventListener('blur', () => {
    if (!systemSheetOpen && phase.get().name !== 'locked') cover()
  })
  const onFocus = () => {
    systemSheetOpen = false
    uncover()
  }
  addEventListener('focus', onFocus)
  addEventListener('pointerdown', onFocus, { capture: true })
  document.addEventListener('visibilitychange', () => (isVisible() ? onVisible() : onHidden()))
  addEventListener('pagehide', () => lock('background'))
  addEventListener('pageshow', (event) => {
    // A page restored from memory must not show anything from before.
    if (event.persisted) location.reload()
  })
  // Timers stop while iOS suspends the app, so elapsed time is what counts.
  setInterval(() => {
    const untouched = Date.now() - touchedAt
    const limit = isBusy() ? MAX_UNTOUCHED_MS : INACTIVITY_MS
    if (phase.get().name === 'unlocked' && untouched > limit) lock('inactivity')
    // Browsers do not always announce that the focus came back.
    if (document.hasFocus()) uncover()
  }, 1_000)
}

export async function start(): Promise<void> {
  for (;;) {
    try {
      const { enrolled } = await client.status()
      if (phase.get().name !== 'starting') return
      return phase.set(enrolled ? { name: 'locked' } : { name: 'welcome' })
    } catch (error) {
      // Left while starting, which ends the worker. Go on when it is seen again.
      if (codeOf(error) !== 'locked') return phase.set({ name: 'failed' })
      while (!isVisible()) {
        await new Promise((resolve) =>
          document.addEventListener('visibilitychange', resolve, { once: true }),
        )
      }
    }
  }
}
