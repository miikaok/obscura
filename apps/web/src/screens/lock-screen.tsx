import type { LockReason } from '@obscura/sdk'
import { ObscuraError } from '@obscura/sdk'
import { useEffect, useState } from 'react'
import { client, openVault, phase } from '../app/session'
import { Logo } from '../components/logo'
import { PinPad } from '../components/pin-pad'
import { Button } from '../components/ui/button'
import { formatDuration } from '../lib/format'
import { codeOf, messageFor } from '../lib/messages'

const reasons: Partial<Record<LockReason, string>> = {
  inactivity: 'Locked after two minutes without activity.',
  'session-ended': 'The session ended. Unlock to continue.',
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

export function LockScreen({ reason }: { reason?: LockReason | undefined }) {
  const [busy, setBusy] = useState(false)
  const [opening, setOpening] = useState(false)
  // A new object per failure, so that repeating the same mistake shakes again.
  const [failure, setFailure] = useState<{ text: string; retryAt: number }>()
  const [lost, setLost] = useState<'recoverable' | 'unknown'>()
  const remaining = useCountdown(failure?.retryAt ?? 0)

  // The challenge is fetched early: iOS opens the passkey prompt only shortly
  // after a tap, and a round trip in between could cost that permission.
  useEffect(() => {
    const prepare = () => {
      if (document.visibilityState !== 'visible') return
      client.prepareUnlock().catch((error: unknown) => {
        if (codeOf(error) === 'not_enrolled')
          return phase.set({ name: 'welcome', unfinished: true })
        if (codeOf(error) !== 'unknown_enrollment') return
        setLost('unknown')
        setFailure({ text: messageFor(error), retryAt: 0 })
      })
    }
    prepare()
    document.addEventListener('visibilitychange', prepare)
    return () => document.removeEventListener('visibilitychange', prepare)
  }, [])

  const unlock = async (pin: Uint8Array<ArrayBuffer>) => {
    setBusy(true)
    setFailure(undefined)
    try {
      const vault = await client.unlock({ pin })
      setOpening(true)
      // Long enough to see the moon open, short enough not to wait for it.
      await new Promise((resolve) => setTimeout(resolve, 260))
      if (!vault.signal.aborted) openVault(vault)
      if (phase.get().name === 'unlocked') return
      // The app was left in the meantime.
      setBusy(false)
      setOpening(false)
    } catch (error) {
      if (codeOf(error) === 'locked') return setBusy(false)
      setFailure(describe(error))
      const gone = ['enrollment_destroyed', 'unknown_enrollment', 'not_enrolled', 'unwrap_failed']
      const code = codeOf(error)
      if (code && gone.includes(code)) {
        setLost(code === 'unknown_enrollment' ? 'unknown' : 'recoverable')
      } else client.prepareUnlock().catch(() => {})
      setBusy(false)
    }
  }

  const recover = () => phase.set({ name: 'recover' })
  // Without this, a browser that a deleted vault left behind is stuck here.
  const startOver = async () => {
    await client.forgetDevice()
    phase.set({ name: 'welcome' })
  }
  return (
    <main className="screen items-center pt-[max(calc(var(--inset-top)+0.5rem),4vh)] pb-[max(calc(var(--inset-bottom)+0.5rem),2.5vh)]">
      <div className="scroller flex w-full flex-1 flex-col items-center justify-evenly gap-4 px-6 short:grid short:grid-cols-2 short:grid-rows-2 short:place-items-center">
        <Logo
          open={opening}
          busy={busy && !opening}
          className="size-[clamp(4rem,13vh,7rem)] shrink-0 short:self-end"
        />
        {lost ? (
          <div className="flex w-full max-w-sm flex-col items-center gap-6 text-center short:col-start-2 short:row-span-2 short:row-start-1">
            <h1 className="text-xl font-medium">This device lost access</h1>
            <p role="alert" className="text-[0.9375rem] leading-snug text-muted">
              {failure?.text}
            </p>
            <div className="flex w-full flex-col gap-2">
              <Button onClick={recover}>Use recovery phrase</Button>
              {lost === 'unknown' && (
                <Button variant="quiet" onClick={startOver}>
                  Set up from the beginning
                </Button>
              )}
            </div>
          </div>
        ) : (
          <PinPad
            title="Enter PIN"
            message={reason && reasons[reason]}
            failure={
              remaining > 0
                ? `Too many wrong PINs. Try again in ${formatDuration(remaining)}.`
                : failure?.text
            }
            busy={busy}
            disabled={remaining > 0}
            onComplete={unlock}
            className="short:contents"
            corner={
              <button
                type="button"
                onClick={recover}
                disabled={busy}
                className="min-h-11 text-[0.9375rem] text-muted active:text-light"
              >
                Recover
              </button>
            }
          />
        )}
      </div>
    </main>
  )
}

function describe(error: unknown): { text: string; retryAt: number } {
  if (error instanceof ObscuraError && error.attempts) {
    const { remaining, waitMs } = error.attempts
    const left = remaining <= 5 ? ` ${plural(remaining, 'attempt')} left.` : ''
    return { text: `Wrong PIN.${left}`, retryAt: waitMs ? Date.now() + waitMs : 0 }
  }
  return { text: messageFor(error), retryAt: 0 }
}

function useCountdown(until: number): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (until <= Date.now()) return
    setNow(Date.now())
    const timer = setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= until) clearInterval(timer)
    }, 500)
    return () => clearInterval(timer)
  }, [until])
  return Math.max(0, until - now)
}
