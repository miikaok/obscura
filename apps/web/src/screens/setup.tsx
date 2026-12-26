// Steps shared by creating a vault and recovering one: PIN, then passkey.
import { type EnrollmentOffer, type NewPasskey, ObscuraError } from '@obscura/sdk'
import { useRef, useState } from 'react'
import { client, openVault, phase } from '../app/session'
import { Loader } from '../components/loader'
import { Logo } from '../components/logo'
import { PIN_LENGTH, PinPad } from '../components/pin-pad'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { codeOf, messageFor } from '../lib/messages'
import { Step } from './step'

interface Position {
  step: number
  steps: number
  onBack?: () => void
}

/** Rejects the PINs everybody tries first. */
function isObvious(pin: Uint8Array): boolean {
  const steps = new Set<number>()
  for (let at = 1; at < pin.length; at++) steps.add((pin[at] ?? 0) - (pin[at - 1] ?? 0))
  const [only] = steps
  return steps.size === 1 && only !== undefined && Math.abs(only) <= 1
}

export function ChoosePin({ onDone, ...position }: Position & { onDone: () => void }) {
  const first = useRef<Uint8Array<ArrayBuffer>>(undefined)
  const [repeating, setRepeating] = useState(false)
  const [failure, setFailure] = useState<string>()

  const complete = async (pin: Uint8Array<ArrayBuffer>) => {
    const earlier = first.current
    if (!earlier) {
      if (isObvious(pin)) {
        pin.fill(0)
        return setFailure('That PIN is too easy to guess. Choose another.')
      }
      first.current = pin
      setFailure(undefined)
      return setRepeating(true)
    }
    const same = earlier.every((digit, at) => digit === pin[at])
    earlier.fill(0)
    first.current = undefined
    if (!same) {
      pin.fill(0)
      setRepeating(false)
      return setFailure('The PINs did not match. Start again.')
    }
    await client.submitPin({ pin })
    onDone()
  }

  return (
    <Step title="Choose a PIN" {...position}>
      <p className="mt-3 text-[1.0625rem] leading-snug text-muted">
        You need this PIN and your passkey every time you unlock. After ten wrong PINs this device
        loses access.
      </p>
      <div className="mt-[clamp(1rem,4vh,2.5rem)]">
        <PinPad
          key={repeating ? 'repeat' : 'first'}
          title={repeating ? 'Repeat the PIN' : `Enter ${PIN_LENGTH} digits`}
          failure={failure}
          onComplete={complete}
        />
      </div>
    </Step>
  )
}

interface PasskeyStepProps extends Position {
  offer: EnrollmentOffer
  revokeOthers: boolean
  onRestart: (message: string) => void
}

export function PasskeyStep({ offer, revokeOthers, onRestart, ...position }: PasskeyStepProps) {
  const [stage, setStage] = useState<'create' | 'confirm' | 'send'>('create')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const passkey = useRef<NewPasskey>(undefined)

  const advance = async () => {
    setBusy(true)
    setFailure(undefined)
    try {
      if (stage === 'create') passkey.current = await client.createPasskey(offer)
      if (stage === 'confirm' && passkey.current) {
        passkey.current = await client.confirmPasskey(offer, passkey.current)
      }
      const created = passkey.current
      if (created && !created.prf) {
        // The second prompt needs a tap of its own.
        setStage('confirm')
        return setBusy(false)
      }
      const retry = stage === 'send' || !created
      setStage('send')
      openVault(
        await (retry ? client.retryEnrollment() : client.finishEnrollment(created, revokeOthers)),
      )
    } catch (error) {
      fail(error)
    }
  }

  const fail = (error: unknown) => {
    setBusy(false)
    const code = codeOf(error)
    if (code === 'passkey_cancelled' || code === 'offline' || code === 'internal') {
      return setFailure(messageFor(error))
    }
    if (code === 'passkey_unsupported') {
      passkey.current = undefined
      setStage('create')
      return setFailure(messageFor(error))
    }
    if (code === 'ceremony_expired' && stage === 'send') {
      // An earlier attempt may have reached the server. Unlocking will tell.
      client.lock('manual')
      return phase.set({ name: 'locked' })
    }
    onRestart(messageFor(error))
  }

  const labels = {
    create: 'Create passkey',
    confirm: 'Confirm with passkey',
    send: 'Try again',
  }
  return (
    <Step
      title={stage === 'confirm' ? 'Confirm the passkey' : 'Add a passkey'}
      {...position}
      footer={
        <>
          {failure && <ErrorText className="mb-2">{failure}</ErrorText>}
          <Button disabled={busy} onClick={advance}>
            {busy ? <Loader label="Working" className="size-6" /> : labels[stage]}
          </Button>
        </>
      }
    >
      <p className="mt-3 text-[1.0625rem] leading-snug text-muted">
        {stage === 'confirm'
          ? 'One more prompt lets the passkey produce the key for this vault.'
          : 'The passkey is the second half of your lock. Face ID or Touch ID releases it, and it never leaves your keychain.'}
      </p>
      <p className="mt-4 text-[0.9375rem] leading-snug text-faint">
        If iCloud Keychain is on, the passkey may sync to your other Apple devices. It cannot open
        the vault without your PIN and this device’s own key.
      </p>
      <div className="grid place-items-center pt-[8vh]">
        <Logo open={stage === 'send'} busy={busy} className="size-32" />
      </div>
    </Step>
  )
}

/** The phrase was mistyped, the code was wrong, and so on. */
export const isInputProblem = (error: unknown): boolean =>
  error instanceof ObscuraError &&
  ['setup_code_rejected', 'invalid_recovery_phrase', 'recovery_rejected'].includes(error.code)
