import { useId } from 'react'
import { cn } from '../lib/cn'
import { MARK } from './logo-path'

interface LoaderProps {
  /** Read to screen readers. Leave out when text next to it says the same. */
  label?: string
  className?: string
}

/**
 * The logo as a loader: its crescent travels around the dark disc, waning and
 * waxing, while the pinhole glimmers. Animated by CSS transforms alone, so it
 * keeps moving while script is busy. Colors come from the text color.
 */
export function Loader({ label, className }: LoaderProps) {
  const clip = useId()
  const { center, radius } = MARK
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: named by aria-label, or hidden.
    <svg
      viewBox="8 8 84 84"
      className={cn('moon size-10', className)}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    >
      <clipPath id={clip}>
        <circle cx={center} cy={center} r={radius} />
      </clipPath>
      <g className="moon-orbit">
        <g clipPath={`url(#${clip})`}>
          <circle cx={center} cy={center} r={radius - 0.3} fill="currentColor" />
          <circle className="moon-shadow" cx={center} cy={42.9} r={35} />
        </g>
        <circle
          className="moon-pinhole"
          cx={center}
          cy={MARK.pinholeY}
          r={3.6}
          fill="currentColor"
        />
      </g>
    </svg>
  )
}
