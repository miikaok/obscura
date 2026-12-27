// Touch handling of the viewer: pinch and pan with momentum and soft edges,
// double tap, pull to dismiss, and sideways drags for scrubbing. Everything
// moves through motion values, so no gesture renders React or touches layout.
import { animate, type MotionValue, motion, useMotionValue } from 'motion/react'
import { type PointerEvent, type ReactNode, useEffect, useEffectEvent, useRef } from 'react'

const MAX_SCALE = 8
const DOUBLE_TAP_SCALE = 2.5
const DOUBLE_TAP_MS = 280
const DISMISS_DISTANCE = 110
const DISMISS_SPEED = 700
/** Movement before a touch counts as a drag, in pixels. */
const SLOP = 7
/** How much of a movement beyond an edge is followed. */
const RESISTANCE = 0.32
const settle = { type: 'spring', bounce: 0, duration: 0.38 } as const
const glide = {
  type: 'inertia',
  power: 0.22,
  timeConstant: 210,
  bounceStiffness: 260,
  bounceDamping: 34,
} as const

interface Point {
  x: number
  y: number
}

export interface Scrubbing {
  onStart: () => void
  /** Sideways distance since the last call, and how far above the start. */
  onMove: (dx: number, rise: number) => void
  onEnd: () => void
}

interface ZoomableProps {
  children: ReactNode
  /** Width divided by height of the picture, if known. */
  aspect: number | undefined
  /** Vertical pull, for fading the backdrop. */
  pull: MotionValue<number>
  onTap: () => void
  onDismiss: () => void
  /** Keeps zoom, position and film where they are. Only a tap still counts. */
  locked: boolean
  scrubbing?: Scrubbing | undefined
}

type Gesture = 'none' | 'undecided' | 'pinch' | 'pan' | 'pull' | 'scrub'

const beyond = (value: number, slack: number) => {
  const inside = Math.min(slack, Math.max(-slack, value))
  return inside + (value - inside) * RESISTANCE
}

export function Zoomable(props: ZoomableProps) {
  const { children, aspect, pull, onTap, onDismiss, locked, scrubbing } = props
  const frame = useRef<HTMLDivElement>(null)
  const scale = useMotionValue(1)
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const pointers = useRef(new Map<number, Point>())
  const state = useRef({
    gesture: 'none' as Gesture,
    /** Unresisted position and scale; what is shown may lag behind an edge. */
    raw: { x: 0, y: 0, scale: 1 },
    start: { x: 0, y: 0 },
    /** Where a turn of the phone would put the picture if it had no edges. */
    turned: undefined as Point | undefined,
    lastTap: 0,
    timer: 0,
  })

  /** How far the picture may move at a zoom level without showing its edge. */
  const slack = (zoom: number) => {
    // Not the bounding box: that is still small while the viewer opens.
    const { clientWidth: width = 1, clientHeight: height = 1 } = frame.current ?? {}
    const ratio = aspect ?? width / height
    const shownWidth = Math.min(width, height * ratio)
    return {
      shownWidth,
      x: Math.max(0, (shownWidth * zoom - width) / 2),
      y: Math.max(0, ((shownWidth / ratio) * zoom - height) / 2),
      /** Zoom at which the picture covers the whole frame. */
      cover: Math.max(width / shownWidth, height / (shownWidth / ratio)),
    }
  }
  const local = (event: PointerEvent): Point => {
    const box = frame.current?.getBoundingClientRect()
    if (!box) return { x: 0, y: 0 }
    return {
      x: event.clientX - box.left - box.width / 2,
      y: event.clientY - box.top - box.height / 2,
    }
  }
  const middle = (): Point & { spread: number } => {
    const [a = { x: 0, y: 0 }, b = a] = [...pointers.current.values()]
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.hypot(a.x - b.x, a.y - b.y) }
  }
  const show = () => {
    const { raw } = state.current
    const edge = slack(raw.scale)
    // Zooming out below the frame or far beyond the limit gets harder, too.
    const zoom =
      raw.scale < 1
        ? raw.scale ** 0.45
        : raw.scale > MAX_SCALE
          ? MAX_SCALE * (raw.scale / MAX_SCALE) ** 0.3
          : raw.scale
    scale.set(zoom)
    x.set(beyond(raw.x, edge.x))
    y.set(beyond(raw.y, edge.y))
  }
  /** Zooms the raw position so that `at` stays under the fingers. */
  const zoomTo = (at: Point, zoom: number) => {
    const { raw } = state.current
    const ratio = zoom / raw.scale
    raw.x = at.x - (at.x - raw.x) * ratio
    raw.y = at.y - (at.y - raw.y) * ratio
    raw.scale = zoom
  }
  const rest = (velocity?: Point) => {
    const { raw } = state.current
    const zoom = Math.min(MAX_SCALE, Math.max(1, raw.scale))
    if (zoom !== raw.scale) zoomTo(middleOfFrame, zoom)
    const edge = slack(zoom)
    animate(scale, zoom, settle)
    for (const [value, axis] of [
      [x, 'x'],
      [y, 'y'],
    ] as const) {
      const limits = { min: -edge[axis], max: edge[axis] }
      const inside = Math.min(limits.max, Math.max(limits.min, raw[axis]))
      if (velocity && inside === raw[axis] && edge[axis] > 0) {
        animate(value, inside, { ...glide, ...limits, velocity: velocity[axis] })
      } else {
        animate(value, inside, settle)
      }
    }
    animate(pull, 0, settle)
  }

  /** Ends whatever a finger or a glide is doing. */
  const interrupt = useEffectEvent(() => {
    const current = state.current
    clearTimeout(current.timer)
    if (current.gesture === 'scrub') scrubbing?.onEnd()
    current.gesture = 'none'
    pointers.current.clear()
    current.raw = { x: x.get(), y: y.get(), scale: scale.get() }
    rest()
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the lock changes, in both directions.
  useEffect(() => {
    interrupt()
    return () => clearTimeout(state.current.timer)
  }, [locked])

  /** Keeps the same spot in view when the phone turns. */
  const refit = useEffectEvent((grown: number) => {
    const { raw, turned: from = { x: x.get(), y: y.get() } } = state.current
    const turned = { x: from.x * grown, y: from.y * grown }
    state.current.turned = turned
    for (const value of [scale, x, y]) value.stop()
    raw.scale = Math.min(MAX_SCALE, Math.max(1, scale.get()))
    const edge = slack(raw.scale)
    raw.x = Math.min(edge.x, Math.max(-edge.x, turned.x))
    raw.y = Math.min(edge.y, Math.max(-edge.y, turned.y))
    show()
  })
  const shownWidth = useEffectEvent(() => slack(1).shownWidth)
  useEffect(() => {
    if (!frame.current) return
    let before = shownWidth()
    const observer = new ResizeObserver(() => {
      const now = shownWidth()
      if (now === before || !now) return
      refit(now / before)
      before = now
    })
    observer.observe(frame.current)
    return () => observer.disconnect()
  }, [])

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button > 0 || pointers.current.size > 1) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const current = state.current
    pointers.current.set(event.pointerId, local(event))
    if (locked) {
      current.start = local(event)
      current.gesture = pointers.current.size === 1 ? 'undecided' : 'none'
    } else if (pointers.current.size === 1) {
      // Catch the picture where it is, even while it glides.
      for (const value of [scale, x, y]) value.stop()
      current.raw = { x: x.get(), y: y.get(), scale: scale.get() }
      current.turned = undefined
      current.start = local(event)
      current.gesture = 'undecided'
    } else {
      if (current.gesture === 'scrub') scrubbing?.onEnd()
      if (current.gesture === 'pull') pull.set(0)
      current.gesture = 'pinch'
    }
  }

  const move = (event: PointerEvent) => {
    const previous = pointers.current.get(event.pointerId)
    if (!previous) return
    const current = state.current
    const before = middle()
    const at = local(event)
    pointers.current.set(event.pointerId, at)
    const after = middle()
    const [dx, dy] = [after.x - before.x, after.y - before.y]

    if (current.gesture === 'undecided') {
      const [sideways, along] = [at.x - current.start.x, at.y - current.start.y]
      if (Math.hypot(sideways, along) < SLOP) return
      if (locked) {
        current.gesture = 'none'
        return
      }
      if (current.raw.scale > 1.01) current.gesture = 'pan'
      else if (Math.abs(sideways) > Math.abs(along)) {
        if (!scrubbing) return
        current.gesture = 'scrub'
        scrubbing.onStart()
      } else current.gesture = 'pull'
    }
    switch (current.gesture) {
      case 'pinch':
        if (before.spread > 0) zoomTo(before, (current.raw.scale * after.spread) / before.spread)
        current.raw.x += dx
        current.raw.y += dy
        return show()
      case 'pan':
        current.raw.x += dx
        current.raw.y += dy
        return show()
      case 'scrub':
        return scrubbing?.onMove(at.x - previous.x, Math.max(0, current.start.y - at.y))
      case 'pull': {
        pull.set(at.y - current.start.y)
        x.set((at.x - current.start.x) * 0.6)
        y.set(pull.get())
        scale.set(1 - Math.min(0.18, Math.abs(pull.get()) / 1800))
      }
    }
  }

  const up = (event: PointerEvent) => {
    if (!pointers.current.has(event.pointerId)) return
    const at = local(event)
    const current = state.current
    pointers.current.delete(event.pointerId)
    if (pointers.current.size === 1) {
      if (locked) return
      // One finger left from a pinch: it goes on panning from here.
      current.raw = { x: x.get(), y: y.get(), scale: current.raw.scale }
      current.gesture = 'pan'
      return
    }
    const { gesture } = current
    current.gesture = 'none'
    switch (gesture) {
      case 'undecided':
        if (event.type === 'pointerup') tap(at)
        return
      case 'scrub':
        return scrubbing?.onEnd()
      case 'pull': {
        const fast = Math.abs(y.getVelocity()) > DISMISS_SPEED && Math.abs(pull.get()) > 30
        if (fast || Math.abs(pull.get()) > DISMISS_DISTANCE) return onDismiss()
        current.raw = { x: 0, y: 0, scale: 1 }
        return rest()
      }
      case 'pan':
        return rest({ x: x.getVelocity(), y: y.getVelocity() })
      case 'pinch':
        return rest()
    }
  }

  const tap = (at: Point) => {
    const current = state.current
    const now = performance.now()
    clearTimeout(current.timer)
    if (!locked && now - current.lastTap < DOUBLE_TAP_MS) {
      current.lastTap = 0
      current.raw = { x: x.get(), y: y.get(), scale: scale.get() }
      if (current.raw.scale > 1.05) current.raw = { x: 0, y: 0, scale: 1 }
      else {
        // Fill the screen when that is a real step, as for film on a tall phone.
        const { cover } = slack(1)
        zoomTo(at, cover > 1.3 ? Math.min(cover, MAX_SCALE) : DOUBLE_TAP_SCALE)
      }
      return rest()
    }
    current.lastTap = now
    current.timer = window.setTimeout(onTap, DOUBLE_TAP_MS)
  }

  return (
    <div
      ref={frame}
      data-zoomable
      className="absolute inset-0 touch-none overflow-hidden"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onWheel={(event) => {
        if (locked) return
        // Trackpads report a pinch as a wheel with the control key.
        for (const value of [scale, x, y]) value.stop()
        const current = state.current
        current.turned = undefined
        if (event.ctrlKey) {
          const zoom = Math.min(
            MAX_SCALE,
            Math.max(1, current.raw.scale * Math.exp(-event.deltaY / 90)),
          )
          zoomTo(local(event as unknown as PointerEvent), zoom)
        } else if (current.raw.scale > 1) {
          current.raw.x -= event.deltaX
          current.raw.y -= event.deltaY
        }
        const edge = slack(current.raw.scale)
        current.raw.x = Math.min(edge.x, Math.max(-edge.x, current.raw.x))
        current.raw.y = Math.min(edge.y, Math.max(-edge.y, current.raw.y))
        show()
      }}
    >
      <motion.div className="size-full will-change-transform" style={{ x, y, scale }}>
        {children}
      </motion.div>
    </div>
  )
}

const middleOfFrame: Point = { x: 0, y: 0 }
