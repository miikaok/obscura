import { ChevronLeft } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import type { ReactNode } from 'react'
import { Button } from '../components/ui/button'

interface StepProps {
  title: string
  /** Position in the flow, 1-based. */
  step?: number
  steps?: number
  onBack?: (() => void) | undefined
  children: ReactNode
  footer?: ReactNode
}

/** Frame of one setup screen: back button, title, content, action at the thumb. */
export function Step({ title, step, steps, onBack, children, footer }: StepProps) {
  const reduced = useReducedMotion()
  return (
    <motion.main
      key={title}
      className="screen"
      initial={reduced ? { opacity: 0 } : { opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.28, ease: [0.22, 0.8, 0.24, 1] }}
    >
      <header className="flex shrink-0 items-center justify-between px-edge pt-[max(var(--clear-top),0.25rem)]">
        {onBack ? (
          <Button variant="quiet" size="icon" className="-ml-3" aria-label="Back" onClick={onBack}>
            <ChevronLeft className="size-6" strokeWidth={1.75} />
          </Button>
        ) : (
          <span className="size-tap" />
        )}
        {step && steps && (
          <p className="tabular text-[0.8125rem] text-faint">
            Step {step} of {steps}
          </p>
        )}
      </header>
      <div
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard must be able to scroll when large text overflows.
        tabIndex={0}
        className="scroller mx-auto w-full max-w-lg min-h-0 flex-1 px-edge pt-3 pb-6 focus-visible:outline-offset-[-4px]"
      >
        <h1 className="text-[1.75rem] leading-tight font-semibold tracking-tight text-balance">
          {title}
        </h1>
        {children}
      </div>
      {footer && (
        <footer className="mx-auto flex w-full max-w-lg shrink-0 flex-col gap-2 px-edge pt-3 pb-[max(calc(var(--inset-bottom)+0.5rem),calc(var(--keyboard)+0.75rem),1.25rem)]">
          {footer}
        </footer>
      )}
    </motion.main>
  )
}
