import type { EnrollmentOffer, ErrorCode, StorageSettings } from '@obscura/sdk'
import { useState } from 'react'
import { client, phase, start } from '../app/session'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { codeOf, messageFor } from '../lib/messages'
import { ChoosePin, PasskeyStep } from './setup'
import { Step } from './step'
import { StorageKeyStep } from './storage-key'

type Stage = 'key' | 'phrase' | 'pin' | 'passkey'
const order: Stage[] = ['key', 'phrase', 'pin', 'passkey']
const WORDS = 24
/** Failures that have to do with the storage key, not with the words. */
const KEY_PROBLEMS: (ErrorCode | undefined)[] = ['storage_rejected', 'storage_unreachable']

export function RecoverVault() {
  const [stage, setStage] = useState<Stage>('key')
  const [offer, setOffer] = useState<EnrollmentOffer>()
  const [settings, setSettings] = useState<StorageSettings>()
  const [failure, setFailure] = useState<string>()
  const position = { step: order.indexOf(stage) + 1, steps: order.length }

  const leave = () => {
    // Ends a check that is still running, and forgets what it found.
    client.lock('manual')
    phase.set({ name: 'starting' })
    void start()
  }
  const askForKey = (message?: string) => {
    client.lock('manual')
    setOffer(undefined)
    setSettings(undefined)
    setFailure(message)
    setStage('key')
  }

  if (stage === 'key' || !settings) {
    return (
      <StorageKeyStep
        {...position}
        failure={failure}
        onBack={leave}
        onDone={async (next) => {
          setSettings(next)
          setFailure(undefined)
          setStage('phrase')
        }}
      >
        <p>Create a new one for this device at your storage provider.</p>
        <p className="mt-3">
          If a phone was lost or stolen, delete its key there first. That is what locks it out of
          the vault.
        </p>
      </StorageKeyStep>
    )
  }
  if (stage === 'phrase' || !offer) {
    return (
      <EnterPhrase
        {...position}
        settings={settings}
        onBack={() => askForKey()}
        onKeyProblem={askForKey}
        onOffer={(next) => {
          setOffer(next)
          // The worker has it now. This page has no further use for it.
          setSettings({ ...settings, secretAccessKey: '' })
          setStage('pin')
        }}
      />
    )
  }
  switch (stage) {
    case 'pin':
      return <ChoosePin {...position} onDone={() => setStage('passkey')} />
    case 'passkey':
      return <PasskeyStep {...position} offer={offer} onRestart={askForKey} />
  }
}

interface EnterPhraseProps {
  step: number
  steps: number
  settings: StorageSettings
  onBack: () => void
  onKeyProblem: (message: string) => void
  onOffer: (offer: EnrollmentOffer) => void
}

function EnterPhrase(props: EnterPhraseProps) {
  const { settings, onOffer, onKeyProblem, ...position } = props
  const [phrase, setPhrase] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [nothingThere, setNothingThere] = useState(false)
  const count = phrase.trim() ? phrase.trim().split(/\s+/).length : 0

  const submit = async () => {
    setBusy(true)
    setProblem(undefined)
    try {
      onOffer(await client.beginRecover(settings, phrase))
    } catch (error) {
      if (KEY_PROBLEMS.includes(codeOf(error))) return onKeyProblem(messageFor(error))
      setNothingThere(codeOf(error) === 'vault_missing')
      setProblem(messageFor(error))
      setBusy(false)
    }
  }
  return (
    <Step
      title="Enter your recovery phrase"
      {...position}
      footer={
        <>
          <Button disabled={busy || count !== WORDS} onClick={submit}>
            {busy ? <Loader label="Checking" className="size-6" /> : 'Continue'}
          </Button>
          {nothingThere && (
            <Button variant="quiet" onClick={() => phase.set({ name: 'create' })}>
              Create a new vault
            </Button>
          )}
        </>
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
