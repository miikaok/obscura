import { cn } from '../../lib/cn'

interface ProgressProps {
  /** 0 to 1. */
  value: number
  label: string
  className?: string
  paused?: boolean
}

export function Progress({ value, label, className, paused }: ProgressProps) {
  const percent = Math.round(Math.min(1, Math.max(0, value)) * 100)
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className={cn('h-1 overflow-hidden rounded-full bg-light/12', className)}
    >
      <div
        className={cn(
          'h-full origin-left rounded-full transition-transform duration-300 ease-out',
          paused ? 'bg-faint' : 'bg-accent',
        )}
        style={{ transform: `scaleX(${value})` }}
      />
    </div>
  )
}
