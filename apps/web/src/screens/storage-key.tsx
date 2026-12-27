// The key that lets this device into the storage. It gives access to encrypted
// objects only, but whoever has it can delete them.
import type { StorageSettings } from '@obscura/sdk'
import { useMutation } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { closeLayer } from '../app/layers'
import { loadStoragePlace } from '../app/storage'
import { useSession } from '../app/vault-session'
import { Loader } from '../components/loader'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { messageFor } from '../lib/messages'
import { Step } from './step'

export interface AccessKey {
  accessKeyId: string
  secretAccessKey: string
}

const empty: AccessKey = { accessKeyId: '', secretAccessKey: '' }
const trimmed = ({ accessKeyId, secretAccessKey }: AccessKey): AccessKey => ({
  accessKeyId: accessKeyId.trim(),
  secretAccessKey: secretAccessKey.trim(),
})
const isComplete = (key: AccessKey) => Boolean(key.accessKeyId.trim() && key.secretAccessKey.trim())

interface FieldsProps {
  id: string
  value: AccessKey
  invalid: boolean
  onChange: (key: AccessKey) => void
  onSubmit: () => void
}

function KeyFields({ id, value, invalid, onChange, onSubmit }: FieldsProps) {
  const field = (name: keyof AccessKey, label: string, type: 'text' | 'password') => (
    <div className="mt-5">
      <label htmlFor={`${id}-${name}`} className="block text-[0.9375rem] font-medium">
        {label}
      </label>
      <input
        id={`${id}-${name}`}
        type={type}
        value={value[name]}
        onChange={(event) => onChange({ ...value, [name]: event.target.value })}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint={name === 'accessKeyId' ? 'next' : 'done'}
        aria-invalid={invalid}
        className="mt-2 h-14 w-full rounded-2xl border border-line bg-raised px-4 font-mono text-[1.0625rem] outline-none select-text focus:border-accent"
      />
    </div>
  )
  return (
    <form
      id={id}
      onSubmit={(event) => {
        event.preventDefault()
        if (isComplete(value)) onSubmit()
      }}
    >
      {field('accessKeyId', 'Access key ID', 'text')}
      {field('secretAccessKey', 'Secret access key', 'password')}
    </form>
  )
}

interface StorageKeyStepProps {
  step: number
  steps: number
  failure: string | undefined
  children: ReactNode
  onBack: () => void
  /** The key is wiped from this screen when it resolves. */
  onDone: (settings: StorageSettings) => Promise<void>
}

/** A step of setting up a vault or opening one on a new device. */
export function StorageKeyStep({ failure, children, onDone, ...position }: StorageKeyStepProps) {
  const [key, setKey] = useState(empty)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState(failure)

  const submit = async () => {
    setBusy(true)
    setProblem(undefined)
    try {
      await onDone({ ...(await loadStoragePlace()), ...trimmed(key) })
    } catch (error) {
      setProblem(messageFor(error))
      setBusy(false)
    }
  }
  return (
    <Step
      title="Enter the storage key"
      {...position}
      footer={
        <Button form="storage-key" type="submit" disabled={busy || !isComplete(key)}>
          {busy ? <Loader label="Checking" className="size-6" /> : 'Continue'}
        </Button>
      }
    >
      <div className="mt-3 text-[1.0625rem] leading-snug text-muted">{children}</div>
      <KeyFields
        id="storage-key"
        value={key}
        invalid={Boolean(problem)}
        onChange={setKey}
        onSubmit={() => void submit()}
      />
      {problem && <ErrorText className="mt-3">{problem}</ErrorText>}
    </Step>
  )
}

/**
 * Gives a device that is already set up another key, or a vault that is kept on
 * the device its first one.
 */
export function EnterStorageKey({ first }: { first: boolean }) {
  const session = useSession()
  const id = useId()
  const [key, setKey] = useState(empty)
  const replace = useMutation({
    mutationFn: async () => {
      const { accessKeyId, secretAccessKey } = trimmed(key)
      if (first) {
        return session.connectStorage({ ...(await loadStoragePlace()), ...trimmed(key) })
      }
      await session.vault.replaceAccessKey(accessKeyId, secretAccessKey)
    },
    onSuccess: () => {
      closeLayer()
      void session.queries.invalidateQueries()
    },
  })
  return (
    <>
      <p className="text-[1.0625rem] leading-snug text-muted">
        {first
          ? 'Encrypted copies of everything in this vault are uploaded to your bucket. Each leaves this device once it is there, and you can then use the vault on other devices as well.'
          : 'Create a new key at your storage provider first. It is checked before it takes the place of the old one, which you can delete there afterwards.'}
      </p>
      <KeyFields
        id={id}
        value={key}
        invalid={replace.isError}
        onChange={setKey}
        onSubmit={() => replace.mutate()}
      />
      {replace.isError && <ErrorText className="mt-3">{messageFor(replace.error)}</ErrorText>}
      <Button
        form={id}
        type="submit"
        className="mt-6 w-full"
        disabled={replace.isPending || !isComplete(key)}
      >
        {replace.isPending ? 'Checking…' : 'Use this key'}
      </Button>
    </>
  )
}
