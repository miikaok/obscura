import type { EnrollmentOffer, StorageSettings } from '@obscura/sdk'
import { useMemo, useState } from 'react'
import { client, phase } from '../app/session'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { ChoosePlace, DeviceInUse, findOccupant, type Occupant, OnlyCopy } from './place'
import { ChoosePin, PasskeyStep } from './setup'
import { Step } from './step'
import { StorageKeyStep } from './storage-key'

type Stage = 'place' | 'only-copy' | 'key' | 'pin' | 'phrase' | 'check' | 'passkey'
const common: Stage[] = ['pin', 'phrase', 'check', 'passkey']

export function CreateVault() {
  const [stage, setStage] = useState<Stage>('place')
  const [place, setPlace] = useState<'device' | 'storage'>('storage')
  const [inUse, setInUse] = useState<Occupant>()
  const [offer, setOffer] = useState<EnrollmentOffer>()
  const [failure, setFailure] = useState<string>()
  const order: Stage[] = ['place', place === 'device' ? 'only-copy' : 'key', ...common]
  const position = { step: order.indexOf(stage) + 1, steps: order.length }

  const begin = async (settings: StorageSettings | null) => {
    setOffer(await client.beginCreate(settings))
    setFailure(undefined)
    setStage('pin')
  }
  /** Ends a check that is still running. */
  const backToPlace = (message?: string) => {
    client.lock('manual')
    setOffer(undefined)
    setFailure(message)
    setStage('place')
  }

  if (inUse) {
    return (
      <DeviceInUse
        {...position}
        occupant={inUse}
        onBack={() => setInUse(undefined)}
        onOpen={() => phase.set({ name: 'recover' })}
        onErased={() => setInUse(undefined)}
      />
    )
  }
  if (stage === 'place') {
    return (
      <ChoosePlace
        {...position}
        failure={failure}
        onBack={() => {
          client.lock('manual')
          phase.set({ name: 'welcome' })
        }}
        onChoose={async (next) => {
          const occupant = await findOccupant().catch(() => undefined)
          if (occupant) return setInUse(occupant)
          setPlace(next)
          setFailure(undefined)
          setStage(next === 'device' ? 'only-copy' : 'key')
        }}
      />
    )
  }
  if (stage === 'only-copy') {
    return <OnlyCopy {...position} onBack={() => backToPlace()} onDone={() => begin(null)} />
  }
  if (stage === 'key' || !offer) {
    return (
      <StorageKeyStep {...position} failure={failure} onBack={() => backToPlace()} onDone={begin}>
        <p>
          You create it at your storage provider, for this one bucket. It lets this device read,
          write and delete the encrypted files, but it cannot decrypt them.
        </p>
      </StorageKeyStep>
    )
  }
  const words = offer.recoveryPhrase?.split(' ') ?? []
  switch (stage) {
    case 'pin':
      return <ChoosePin {...position} onDone={() => setStage('phrase')} />
    case 'phrase':
      return <RecoveryPhrase {...position} words={words} onDone={() => setStage('check')} />
    case 'check':
      return (
        <CheckPhrase
          {...position}
          words={words}
          onBack={() => setStage('phrase')}
          onDone={() => setStage('passkey')}
        />
      )
    case 'passkey':
      return (
        <PasskeyStep
          {...position}
          offer={offer}
          onRestart={(message) => {
            backToPlace(message)
            if (place === 'storage') setStage('key')
          }}
        />
      )
  }
}

interface PhraseProps {
  step: number
  steps: number
  words: string[]
  onBack?: () => void
  onDone: () => void
}

function RecoveryPhrase({ words, onDone, ...position }: PhraseProps) {
  const [shown, setShown] = useState(false)
  return (
    <Step
      title={shown ? 'Write these down' : 'Your recovery phrase'}
      {...position}
      footer={
        shown ? (
          <Button onClick={onDone}>I wrote them down</Button>
        ) : (
          <Button onClick={() => setShown(true)}>Show the words</Button>
        )
      }
    >
      {shown ? (
        <ol className="mt-5 grid grid-flow-col grid-cols-2 grid-rows-12 gap-x-6 rounded-2xl bg-raised px-5 py-3">
          {words.map((word, index) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: words can repeat, positions cannot.
              key={index}
              className="flex items-baseline gap-3 py-[clamp(0.125rem,0.7vh,0.5rem)]"
            >
              <span className="tabular w-5 text-right text-[0.8125rem] text-faint">
                {index + 1}
              </span>
              <span className="font-mono text-[1rem]">{word}</span>
            </li>
          ))}
        </ol>
      ) : (
        <>
          <p className="mt-3 text-[1.0625rem] leading-snug text-muted">
            These 24 words open the vault if you lose this phone or forget the PIN. You do not need
            them for everyday unlocking, so there is nothing to memorize.
          </p>
          <p className="mt-4 text-[1.0625rem] leading-snug text-light">
            If you lose both the phone and the words, nobody can open the vault. There is no reset,
            and nobody can help, not even your storage provider.
          </p>
          <p className="mt-4 text-[1.0625rem] leading-snug text-muted">
            Use paper, and keep it away from the phone. A screenshot can end up in iCloud Photos.
          </p>
        </>
      )}
    </Step>
  )
}

const QUESTIONS = 3
const CHOICES = 6

function sample<T>(items: readonly T[], count: number): T[] {
  const pool = [...items]
  return Array.from({ length: Math.min(count, pool.length) }, () => {
    const [value = 0] = crypto.getRandomValues(new Uint32Array(1))
    return pool.splice(value % pool.length, 1)[0] as T
  })
}

function CheckPhrase({ words, onDone, onBack, ...position }: PhraseProps) {
  const questions = useMemo(
    () =>
      sample([...words.keys()], QUESTIONS).map((index) => {
        const answer = words[index] as string
        const others = [...new Set(words)].filter((word) => word !== answer)
        return { index, answer, choices: sample([answer, ...sample(others, CHOICES - 1)], CHOICES) }
      }),
    [words],
  )
  const [at, setAt] = useState(0)
  const [wrong, setWrong] = useState(false)
  const question = questions[at]
  if (!question) return null

  const choose = (word: string) => {
    if (word !== question.answer) return setWrong(true)
    setWrong(false)
    if (at + 1 === questions.length) onDone()
    else setAt(at + 1)
  }
  return (
    <Step title="Check your copy" {...position} {...(onBack ? { onBack } : {})}>
      <p className="mt-3 text-[1.0625rem] text-muted" aria-live="polite">
        Which word is number <span className="tabular text-light">{question.index + 1}</span>?
      </p>
      <div className="mt-6 grid grid-cols-2 gap-2.5">
        {question.choices.map((word) => (
          <Button
            key={`${at}-${word}`}
            variant="secondary"
            className="font-mono font-normal"
            onClick={() => choose(word)}
          >
            {word}
          </Button>
        ))}
      </div>
      {wrong && (
        <ErrorText className="mt-5">
          That is not word {question.index + 1}. Compare it with your paper, or go back to see the
          words again.
        </ErrorText>
      )}
    </Step>
  )
}
