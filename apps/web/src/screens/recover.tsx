import type { EnrollmentOffer, ErrorCode, VaultSource } from '@obscura/sdk'
import { useState } from 'react'
import { client, phase, start } from '../app/session'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { codeOf, messageFor } from '../lib/messages'
import { DeviceInUse, FindVault, findOccupant, type Occupant } from './place'
import { ChoosePin, PasskeyStep } from './setup'
import { Step } from './step'
import { StorageKeyStep } from './storage-key'

type Stage = 'place' | 'key' | 'phrase' | 'in-use' | 'pin' | 'passkey'
const WORDS = 24
/** Failures that have to do with where the vault is, not with the words. */
const PLACE_PROBLEMS: (ErrorCode | undefined)[] = [
  'storage_rejected',
  'storage_unreachable',
  'backup_invalid',
  'backup_foreign',
  'source_unreadable',
]

export function RecoverVault() {
  const [stage, setStage] = useState<Stage>('place')
  const [offer, setOffer] = useState<EnrollmentOffer>()
  const [source, setSource] = useState<VaultSource>()
  const [files, setFiles] = useState<File[]>()
  const [occupant, setOccupant] = useState<Occupant>('vault')
  const [failure, setFailure] = useState<string>()
  const viaKey = stage === 'key' || source?.from === 'storage'
  const order: Stage[] = [
    'place',
    ...(viaKey ? (['key'] as const) : []),
    'phrase',
    'pin',
    'passkey',
  ]
  const at = order.indexOf(stage === 'in-use' ? 'phrase' : stage)
  const position = { step: at + 1, steps: order.length }

  const leave = () => {
    // Ends a check that is still running, and forgets what it found.
    client.lock('manual')
    phase.set({ name: 'starting' })
    void start()
  }
  const backToPlace = (message?: string) => {
    client.lock('manual')
    setOffer(undefined)
    setSource(undefined)
    setFiles(undefined)
    setFailure(message)
    setStage(viaKey && message ? 'key' : 'place')
  }

  if (stage === 'place') {
    return (
      <FindVault
        {...position}
        failure={failure}
        onBack={leave}
        onChoose={(place) => {
          setFailure(undefined)
          if (place === 'storage') return setStage('key')
          if (place !== 'device') setFiles(place)
          setSource(place === 'device' ? { from: 'device' } : { from: 'backup', files: place })
          setStage('phrase')
        }}
      />
    )
  }
  if (stage === 'key' || !source) {
    return (
      <StorageKeyStep
        {...position}
        failure={failure}
        onBack={() => backToPlace()}
        onDone={async (settings) => {
          setSource({ from: 'storage', settings })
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
  if (stage === 'in-use') {
    return (
      <DeviceInUse
        {...position}
        occupant={occupant}
        onBack={() => backToPlace()}
        onOpen={() => {
          setFiles(undefined)
          if (occupant !== 'vault') return backToPlace()
          setSource({ from: 'device' })
          setStage('phrase')
        }}
        onErased={() => setStage('phrase')}
      />
    )
  }
  if (stage === 'phrase' || !offer) {
    return (
      <EnterPhrase
        {...position}
        source={source}
        onBack={() => backToPlace()}
        onPlaceProblem={backToPlace}
        onInUse={async () => {
          setOccupant((await findOccupant()) ?? 'vault')
          setStage('in-use')
        }}
        onOffer={(next) => {
          setOffer(next)
          if (source.from === 'storage') {
            // The worker has it now. This page has no further use for it.
            setSource({ from: 'storage', settings: { ...source.settings, secretAccessKey: '' } })
          }
          setStage('pin')
        }}
      />
    )
  }
  switch (stage) {
    case 'pin':
      return <ChoosePin {...position} onDone={() => setStage('passkey')} />
    case 'passkey':
      return <PasskeyStep {...position} offer={offer} backup={files} onRestart={backToPlace} />
  }
}

interface EnterPhraseProps {
  step: number
  steps: number
  source: VaultSource
  onBack: () => void
  onPlaceProblem: (message: string) => void
  /** The device keeps another vault, which would lose its way in. */
  onInUse: () => Promise<void>
  onOffer: (offer: EnrollmentOffer) => void
}

function EnterPhrase(props: EnterPhraseProps) {
  const { source, onOffer, onPlaceProblem, onInUse, ...position } = props
  const [phrase, setPhrase] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [nothingThere, setNothingThere] = useState(false)
  const count = phrase.trim() ? phrase.trim().split(/\s+/).length : 0

  const submit = async () => {
    setBusy(true)
    setProblem(undefined)
    try {
      onOffer(await client.beginRecover(source, phrase))
    } catch (error) {
      if (codeOf(error) === 'device_in_use') return onInUse()
      if (PLACE_PROBLEMS.includes(codeOf(error))) return onPlaceProblem(messageFor(error))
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
