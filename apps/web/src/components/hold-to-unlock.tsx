import { animate, useMotionValue, useMotionValueEvent } from 'motion/react'
import { useEffect, useRef } from 'react'
import { useDragTick } from '../lib/haptics'
import { LOCKED, MARK, moonPath, pinholeRadius } from './logo-path'

const HOLD_SECONDS = 1.1
/** The full moon stays for a moment, long enough for its tick to play. */
const FULL_MS = 90

interface HoldToUnlockProps {
  onUnlock: () => void
  /** Reported so that the button does not fade away under the finger. */
  onHold: (holding: boolean) => void
}

/** The moon has to be held until it is full. A tap or a swipe does nothing. */
export function HoldToUnlock({ onUnlock, onHold }: HoldToUnlockProps) {
  const light = useMotionValue(LOCKED)
  const moon = useRef<SVGPathElement>(null)
  const pinhole = useRef<SVGCircleElement>(null)
  const running = useRef<ReturnType<typeof animate>>(undefined)
  const leaving = useRef(0)
  const [surface, tick] = useDragTick()

  useMotionValueEvent(light, 'change', (value) => {
    moon.current?.setAttribute('d', moonPath(value))
    pinhole.current?.setAttribute('r', pinholeRadius(value))
  })
  useEffect(
    () => () => {
      running.current?.stop()
      clearTimeout(leaving.current)
    },
    [],
  )

  const press = () => {
    onHold(true)
    running.current?.stop()
    running.current = animate(light, 1, {
      duration: HOLD_SECONDS,
      ease: 'linear',
      onComplete: () => {
        tick()
        leaving.current = window.setTimeout(onUnlock, FULL_MS)
      },
    })
  }
  const release = () => {
    onHold(false)
    // Held to the end: letting go now does not take it back.
    if (leaving.current) return
    running.current?.stop()
    running.current = animate(light, LOCKED, { duration: 0.25 })
  }
  return (
    <button
      ref={surface}
      type="button"
      className="relative flex touch-none flex-col items-center gap-2 px-6 py-2 text-[0.9375rem] text-light"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        press()
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={({ key, repeat }) => {
        if (!repeat && (key === 'Enter' || key === ' ')) press()
      }}
      onKeyUp={release}
      onBlur={release}
    >
      <svg viewBox="8 8 84 84" className="size-16" aria-hidden="true">
        <circle cx={MARK.center} cy={MARK.center} r={MARK.radius} fill={MARK.dark} />
        <path ref={moon} d={moonPath(LOCKED)} fill={MARK.light} />
        <circle ref={pinhole} cx={MARK.center} cy={MARK.pinholeY} r={0} fill={MARK.light} />
      </svg>
      Hold to unlock
    </button>
  )
}
