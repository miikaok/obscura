import { animate, motion, useMotionValue, useReducedMotion } from 'motion/react'
import { useEffect, useRef } from 'react'
import { LOCKED, MARK, moonPath, pinholeRadius } from './logo-path'

interface LogoProps {
  /** The moon waxes and its pinhole opens. Changes are animated. */
  open: boolean
  /** The crescent circles the disc until the work is done. */
  busy?: boolean
  className?: string
}

export function Logo({ open, busy = false, className }: LogoProps) {
  const turn = useMotionValue(0)
  const moon = useRef<SVGPathElement>(null)
  const pinhole = useRef<SVGCircleElement>(null)
  const light = useRef(open ? 1 : LOCKED)
  const reduced = useReducedMotion()

  useEffect(() => {
    const target = open ? 1 : LOCKED
    const draw = (value: number) => {
      light.current = value
      moon.current?.setAttribute('d', moonPath(value))
      pinhole.current?.setAttribute('r', pinholeRadius(value))
    }
    if (reduced) return draw(target)
    const controls = animate(light.current, target, {
      duration: 0.55,
      ease: [0.22, 0.8, 0.24, 1],
      onUpdate: draw,
    })
    return () => controls.stop()
  }, [open, reduced])

  useEffect(() => {
    if (!busy || reduced) return
    const orbit = animate(turn, turn.get() + 360, {
      duration: 2,
      ease: 'linear',
      repeat: Number.POSITIVE_INFINITY,
    })
    return () => {
      orbit.stop()
      const upright = Math.ceil(turn.get() / 360) * 360
      animate(turn, upright, { duration: 0.5, ease: [0.22, 0.8, 0.24, 1] })
    }
  }, [busy, reduced, turn])

  const { center, radius } = MARK
  return (
    <motion.svg
      style={{ rotate: turn }}
      viewBox="8 8 84 84"
      className={className}
      aria-hidden="true"
    >
      <circle cx={center} cy={center} r={radius} fill={MARK.dark} />
      <path ref={moon} d={moonPath(light.current)} fill={MARK.light} />
      <circle
        ref={pinhole}
        cx={center}
        cy={MARK.pinholeY}
        r={pinholeRadius(light.current)}
        fill={MARK.light}
      />
    </motion.svg>
  )
}
