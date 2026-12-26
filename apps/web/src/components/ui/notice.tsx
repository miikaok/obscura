import type { ReactNode } from 'react'
import { cn } from '../../lib/cn'

/** Error text. Announced when it appears, and never the only sign of a state. */
export function ErrorText({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p role="alert" className={cn('text-[0.9375rem] leading-snug text-danger', className)}>
      {children}
    </p>
  )
}
