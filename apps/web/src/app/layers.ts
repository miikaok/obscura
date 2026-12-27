// Sheets and the viewer, stacked above the library. The system back gesture
// closes the top one. The history entry holds only a depth, never what was open.
import { Store } from '../lib/store'

export type Layer =
  | { type: 'viewer'; fileId: string; origin?: DOMRect }
  | { type: 'export'; fileId: string }
  | { type: 'delete'; fileId: string }
  | { type: 'transfers' }
  | { type: 'changes' }
  | { type: 'settings' }
  /** `first`: for a vault that has been on this device only. */
  | { type: 'storage-key'; first: boolean }
  | { type: 'backup' }
  | { type: 'restore' }
  | { type: 'device-test' }

export const layers = new Store<readonly Layer[]>([])
/** While set, the back gesture is refused. Only the viewer's lock uses this. */
export const pinned = new Store(false)
/** Between a lock and the end of its way back through the history. */
let leaving = false
/** Whether the history holds entries that were made since the last lock. */
let visited = false

export function openLayer(layer: Layer): void {
  layers.set((stack) => [...stack, layer])
  visited = true
  history.pushState({ depth: layers.get().length }, '')
}

export function closeLayer(count = 1): void {
  if (layers.get().length >= count) history.go(-count)
}

/** Called on lock. Leaves no way back to what was open. */
export function dropLayers(): void {
  pinned.set(false)
  const { length } = layers.get()
  layers.set([])
  leaving = true
  if (length) history.go(-length)
  else sealHistory()
}

/**
 * Safari keeps pictures of earlier history entries and shows them during a
 * swipe. A new entry discards those ahead and renews the one behind, so it has
 * to wait until the lock screen is what there is to see.
 */
function sealHistory(): void {
  leaving = false
  if (!visited) return
  visited = false
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (layers.get().length === 0) history.pushState({ depth: 0 }, '')
    }),
  )
}

export function startLayers(): void {
  history.replaceState({ depth: 0 }, '')
  addEventListener('popstate', ({ state }) => {
    if (leaving) return sealHistory()
    const depth = (state as { depth?: number } | null)?.depth ?? 0
    const current = layers.get().length
    if (pinned.get() && depth < current) return history.pushState({ depth: current }, '')
    layers.set((stack) => (depth < stack.length ? stack.slice(0, depth) : stack))
  })
}
