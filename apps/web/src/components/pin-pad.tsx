import { Delete } from 'lucide-react'
import { motion, useAnimationControls, useReducedMotion } from 'motion/react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { cn } from '../lib/cn'
import { tapTick } from '../lib/haptics'

export const PIN_LENGTH = 6
const ZERO = 0x30

interface PinPadProps {
  title: string
  message?: ReactNode
  /** Turns the message red and shakes the dots whenever it changes. */
  failure?: string | undefined
  disabled?: boolean
  busy?: boolean
  /** Receives ASCII digits and owns the buffer. */
  onComplete: (pin: Uint8Array<ArrayBuffer>) => void
  /** Bottom left corner of the pad. */
  corner?: ReactNode
  /** On its side the pad has two parts, heading and keys, for two columns. */
  className?: string
}

/**
 * The digits live in one buffer that is handed over or wiped, never in React
 * state or an input element, where the browser could keep or suggest them.
 */
export function PinPad(props: PinPadProps) {
  const {
    title,
    message,
    failure,
    disabled = false,
    busy = false,
    onComplete,
    corner,
    className,
  } = props
  const digits = useRef(new Uint8Array(PIN_LENGTH))
  const [count, setCount] = useState(0)
  const dots = useAnimationControls()
  const reduced = useReducedMotion()
  const blocked = disabled || busy

  useEffect(() => {
    if (failure && !reduced) {
      void dots.start({ x: [0, -11, 9, -6, 4, 0], transition: { duration: 0.38 } })
    }
  }, [failure, dots, reduced])

  useEffect(() => () => void digits.current.fill(0), [])

  const press = (digit: number) => {
    if (blocked || count >= PIN_LENGTH) return
    digits.current[count] = ZERO + digit
    if (count + 1 < PIN_LENGTH) return setCount(count + 1)
    const pin = digits.current
    digits.current = new Uint8Array(PIN_LENGTH)
    setCount(0)
    onComplete(pin)
  }
  const erase = () => {
    if (blocked || count === 0) return
    digits.current[count - 1] = 0
    setCount(count - 1)
  }

  // Hardware keyboards.
  const handlers = useRef({ press, erase })
  handlers.current = { press, erase }
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (/^\d$/.test(event.key)) handlers.current.press(Number(event.key))
      else if (event.key === 'Backspace') handlers.current.erase()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  const filled = busy ? PIN_LENGTH : count
  return (
    <div
      className={cn(
        'flex w-full flex-col items-center short:grid short:grid-cols-2 short:place-items-center',
        className,
      )}
    >
      <div className="flex flex-col items-center short:self-start">
        <h1 className="text-center text-xl font-medium tracking-tight">{title}</h1>
        <div
          role={failure ? 'alert' : undefined}
          className={cn(
            'mt-2 flex min-h-11 max-w-76 items-start justify-center text-center text-[0.9375rem] leading-snug text-balance',
            failure ? 'text-danger' : 'text-muted',
          )}
        >
          {failure ?? message}
        </div>
        <motion.div
          animate={dots}
          role="status"
          aria-label={busy ? 'Checking' : `${count} of ${PIN_LENGTH} digits entered`}
          className={cn('mt-3 flex h-4 items-center gap-5', busy && 'motion-safe:animate-pulse')}
        >
          {Array.from({ length: PIN_LENGTH }, (_, index) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: the dots never move.
              key={index}
              className={cn(
                'size-3 rounded-full transition-colors duration-100',
                index < filled ? 'bg-light' : 'bg-light/15',
              )}
            />
          ))}
        </motion.div>
      </div>
      <div
        className={cn(
          'mt-[clamp(1.25rem,5vh,3rem)] short:col-start-2 short:row-span-2 short:row-start-1 short:mt-0 grid grid-cols-3 gap-x-5 gap-y-[clamp(0.375rem,1.4vh,0.875rem)] transition-opacity',
          blocked && 'opacity-35',
        )}
      >
        {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((digit) => (
          <Key key={digit} digit={digit} disabled={blocked} onPress={press} />
        ))}
        <div className="grid place-items-center">{corner}</div>
        <Key digit={0} disabled={blocked} onPress={press} />
        <button
          type="button"
          aria-label="Delete digit"
          disabled={blocked || count === 0}
          onClick={erase}
          className="grid place-items-center rounded-full text-muted transition-opacity active:text-light disabled:opacity-0"
        >
          <Delete className="size-6" strokeWidth={1.5} />
        </button>
      </div>
    </div>
  )
}

interface KeyProps {
  digit: number
  disabled: boolean
  onPress: (digit: number) => void
}

function Key({ digit, disabled, onPress }: KeyProps) {
  return (
    <button
      ref={tapTick}
      type="button"
      disabled={disabled}
      onClick={() => onPress(digit)}
      className="tabular relative disabled:pointer-events-none grid size-[clamp(3.75rem,9.6vh,5rem)] place-items-center rounded-full bg-raised text-[1.875rem] font-light transition-colors duration-200 active:bg-light/25 active:duration-0"
    >
      {digit}
    </button>
  )
}
