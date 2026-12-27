import { AnimatePresence, motion, useDragControls, useReducedMotion } from 'motion/react'
import { Dialog } from 'radix-ui'
import type { ReactNode } from 'react'

interface SheetProps {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
}

/** Bottom sheet. Radix provides focus and semantics, Motion the gesture. */
export function Sheet({ open, onClose, title, children }: SheetProps) {
  const drag = useDragControls()
  const reduced = useReducedMotion()
  const hidden = reduced ? { opacity: 0 } : { y: '100%' }
  const shown = reduced ? { opacity: 1 } : { y: 0 }
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <AnimatePresence>
        {open && (
          <Dialog.Portal forceMount>
            <motion.div
              className="fixed inset-0 z-40 bg-black/60"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
            />
            <Dialog.Content forceMount asChild aria-describedby={undefined}>
              <motion.div
                className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[calc(100%-var(--clear-top)-0.75rem)] max-w-lg flex-col rounded-t-sheet bg-raised outline-none sm:bottom-6 sm:max-h-[calc(100%-3rem)] sm:rounded-sheet"
                initial={hidden}
                animate={shown}
                exit={hidden}
                transition={
                  reduced ? { duration: 0.15 } : { type: 'spring', bounce: 0, duration: 0.38 }
                }
                drag={reduced ? false : 'y'}
                dragControls={drag}
                dragListener={false}
                dragConstraints={{ top: 0, bottom: 0 }}
                dragElastic={{ top: 0, bottom: 1 }}
                onDragEnd={(_, { offset, velocity }) => {
                  if (offset.y > 120 || velocity.y > 500) onClose()
                }}
              >
                <div
                  className="flex shrink-0 touch-none flex-col items-center px-edge pt-2.5 pb-3"
                  onPointerDown={(event) => drag.start(event)}
                >
                  <div className="h-1 w-9 rounded-full bg-light/20" />
                  <Dialog.Title className="mt-4 w-full text-xl font-semibold tracking-tight">
                    {title}
                  </Dialog.Title>
                </div>
                <div className="scroller min-h-0 flex-1 px-edge pb-[max(1.5rem,calc(var(--inset-bottom)+0.75rem))]">
                  {children}
                </div>
              </motion.div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  )
}
