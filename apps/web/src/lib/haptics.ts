// The touches that iOS confirms with a tick. Safari has no vibration API: the
// package lays a transparent native switch over the control, and iOS ticks when
// a finger flips it. Since iOS 26.5 code alone cannot cause a tick, so results
// that arrive later, like a wrong PIN, cannot have one. Elsewhere, and with
// system haptics turned off, all of this does nothing.
import { hapticDrag, hapticTrigger } from 'ios-haptics'
import { type RefCallback, useCallback, useRef } from 'react'

/** `ref` for a button that ticks when tapped. */
export const tapTick: RefCallback<HTMLElement> = (element) => hapticTrigger(element)

/** For a surface that is held or dragged: its `ref`, and a tick on demand. */
export function useDragTick(): [RefCallback<HTMLElement>, () => void] {
  const drag = useRef<ReturnType<typeof hapticDrag>>(undefined)
  const ref = useCallback((element: HTMLElement | null) => {
    drag.current = hapticDrag(element)
    return () => {
      drag.current?.destroy()
      drag.current = undefined
    }
  }, [])
  return [ref, useCallback(() => drag.current?.trigger(), [])]
}
