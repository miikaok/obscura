import type { EnrollmentOffer } from '@obscura/sdk'
import { useState } from 'react'
import { client, phase, start } from '../app/session'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { messageFor } from '../lib/messages'
import { ChoosePin, PasskeyStep } from './setup'
import { Step } from './step'

type Stage = 'phrase' | 'devices' | 'pin' | 'passkey'
const order: Stage[] = ['phrase', 'devices', 'pin', 'passkey']
const WORDS = 24

export function RecoverVault() {
  const [stage, setStage] = useState<Stage>('phrase')
  const [offer, setOffer] = useState<EnrollmentOffer>()
  const [revokeOthers, setRevokeOthers] = useState(true)
  const [failure, setFailure] = useState<string>()
  const position = { step: order.indexOf(stage) + 1, steps: order.length }

  if (stage === 'phrase' || !offer) {
    return (
      <EnterPhrase
        {...position}
        failure={failure}
        onOffer={(next) => {
          setOffer(next)
          setFailure(undefined)
          setStage('devices')
        }}
      />
    )
  }
  switch (stage) {
    case 'devices':
      return (
        <OtherDevices
          {...position}
          onChoose={(revoke) => {
            setRevokeOthers(revoke)
            setStage('pin')
          }}
        />
      )
    case 'pin':
      return (
        <ChoosePin
          {...position}
          onBack={() => setStage('devices')}
          onDone={() => setStage('passkey')}
        />
      )
    case 'passkey':
      return (
        <PasskeyStep
          {...position}
          offer={offer}
          revokeOthers={revokeOthers}
          onRestart={(message) => {
            client.lock('manual')
            setOffer(undefined)
            setFailure(message)
            setStage('phrase')
          }}
        />
      )
  }
}

interface EnterPhraseProps {
  step: number
  steps: number
  failure: string | undefined
  onOffer: (offer: EnrollmentOffer) => void
}

function EnterPhrase({ failure, onOffer, ...position }: EnterPhraseProps) {
  const [phrase, setPhrase] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState(failure)
  const count = phrase.trim() ? phrase.trim().split(/\s+/).length : 0

  const submit = async () => {
    setBusy(true)
    setProblem(undefined)
    try {
      onOffer(await client.beginRecover(phrase))
    } catch (error) {
      setProblem(messageFor(error))
      setBusy(false)
    }
  }
  const leave = () => {
    // Ends a check that is still running, and forgets what it found.
    client.lock('manual')
    phase.set({ name: 'starting' })
    void start()
  }
  return (
    <Step
      title="Enter your recovery phrase"
      {...position}
      onBack={leave}
      footer={
        <Button disabled={busy || count !== WORDS} onClick={submit}>
          {busy ? <Loader label="Checking" className="size-6" /> : 'Continue'}
        </Button>
      }
    >
      <label htmlFor="phrase" className="mt-3 block text-[1.0625rem] leading-snug text-muted">
        All 24 words, in order, with spaces between them.
      </label>
      <textarea
        id="phrase"
        value={phrase}
        onChange={(event) => setPhrase(event.target.value)}
        rows={6}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={Boolean(problem)}
        aria-describedby="phrase-count"
        className="mt-5 w-full resize-none rounded-2xl border border-line bg-raised p-4 font-mono text-[1.0625rem] leading-relaxed outline-none select-text focus:border-accent"
      />
      <p id="phrase-count" className="tabular mt-2 text-[0.9375rem] text-faint">
        {count} of {WORDS} words
      </p>
      {problem && <ErrorText className="mt-3">{problem}</ErrorText>}
    </Step>
  )
}

interface OtherDevicesProps {
  step: number
  steps: number
  onChoose: (revoke: boolean) => void
}

function OtherDevices({ onChoose, ...position }: OtherDevicesProps) {
  return (
    <Step
      title="Did you lose a device?"
      {...position}
      footer={
        <>
          <Button onClick={() => onChoose(true)}>Remove all other devices</Button>
          <Button variant="secondary" onClick={() => onChoose(false)}>
            Keep them
          </Button>
        </>
      }
    >
      <p className="mt-3 text-[1.0625rem] leading-snug text-muted">
        The phrase is correct. This device will be added to the vault with a new PIN and passkey.
      </p>
      <p className="mt-4 text-[1.0625rem] leading-snug text-muted">
        If another device was lost or stolen, remove it now. If you are only adding this one, keep
        the others. Safari and the Home Screen app count as two devices.
      </p>
    </Step>
  )
}
