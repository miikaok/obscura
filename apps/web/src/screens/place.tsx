// Where a vault is kept: on this device only, or as encrypted copies in a storage.
import { useEffect, useRef, useState } from 'react'
import { isAppleTouch, isInstalled } from '../app/platform'
import { client, expectSystemSheet } from '../app/session'
import { Button } from '../components/ui/button'
import { ErrorText } from '../components/ui/notice'
import { cn } from '../lib/cn'
import { count } from '../lib/format'
import { messageFor } from '../lib/messages'
import { Step } from './step'

/** Safari clears websites that were not used for seven days. The app is exempt. */
const mayKeepVault = !isAppleTouch || isInstalled
const NEEDS_INSTALLATION = 'Only in the Home Screen app. Safari may delete what websites store.'

interface ChoiceProps {
  title: string
  text: string
  disabled?: boolean
  onClick: () => void
}

function Choice({ title, text, disabled = false, onClick }: ChoiceProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'rounded-2xl border border-line bg-raised px-5 py-4 text-left',
        !disabled && 'active:bg-lifted',
      )}
    >
      <span className={cn('block text-[1.0625rem] font-medium', disabled && 'text-muted')}>
        {title}
      </span>
      <span className="mt-1 block text-[0.9375rem] leading-snug text-muted">{text}</span>
    </button>
  )
}

interface Position {
  step: number
  steps: number
  onBack: () => void
}

/** Whether this device keeps a vault, even if it lost access to it. */
export function useVaultOnDevice(): boolean | undefined {
  const [onDevice, setOnDevice] = useState<boolean>()
  useEffect(() => {
    let current = true
    client
      .status()
      .then((status) => current && setOnDevice(status.onDevice))
      // Setup finds out again before it changes anything.
      .catch(() => current && setOnDevice(false))
    return () => {
      current = false
    }
  }, [])
  return onDevice
}

export function ChoosePlace(
  props: Position & {
    failure: string | undefined
    onChoose: (place: 'device' | 'storage') => void
  },
) {
  const { onChoose, failure, ...position } = props
  return (
    <Step title="Where should the vault be?" {...position}>
      <div className="mt-6 flex flex-col gap-3">
        <Choice
          title="Only on this device"
          text={
            mayKeepVault
              ? 'Nothing is uploaded. If you lose the device, only your own backups are left.'
              : NEEDS_INSTALLATION
          }
          disabled={!mayKeepVault}
          onClick={() => onChoose('device')}
        />
        <Choice
          title="In a storage bucket"
          text="Encrypted copies go to a bucket you own, so they survive the loss of this device. Needs a storage key."
          onClick={() => onChoose('storage')}
        />
      </div>
      <p className="mt-5 text-[0.9375rem] leading-snug text-faint">
        Everything is encrypted on this device either way. You can add a storage bucket later.
      </p>
      {failure && <ErrorText className="mt-4">{failure}</ErrorText>}
    </Step>
  )
}

export function OnlyCopy({ onDone, ...position }: Position & { onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const go = async () => {
    setBusy(true)
    setFailure(undefined)
    try {
      await onDone()
    } catch (error) {
      setFailure(messageFor(error))
      setBusy(false)
    }
  }
  return (
    <Step
      title="This device will hold the only copy"
      {...position}
      footer={
        <>
          {failure && <ErrorText className="mb-2">{failure}</ErrorText>}
          <Button disabled={busy} onClick={go}>
            I will make backups
          </Button>
        </>
      }
    >
      <p className="mt-3 text-[1.0625rem] leading-snug text-light">
        If the device is lost, broken or erased, everything since your last backup is gone. The 24
        recovery words open the vault, but they do not contain your photos.
      </p>
      <p className="mt-4 text-[1.0625rem] leading-snug text-muted">
        Removing Obscura from the Home Screen or clearing website data can delete the vault as well.
        iOS may also do it when space runs out.
      </p>
      <p className="mt-4 text-[1.0625rem] leading-snug text-muted">
        Obscura makes backups as encrypted files. Keep them on a computer or a drive, not only on
        this device. The app shows what is not backed up yet.
      </p>
    </Step>
  )
}

/** What a new vault would shut out: a vault, or a number of unfinished uploads. */
export type Occupant = 'vault' | number

export async function findOccupant(): Promise<Occupant | undefined> {
  const { onDevice, waiting } = await client.status()
  return onDevice ? 'vault' : waiting || undefined
}

interface DeviceInUseProps extends Position {
  occupant: Occupant
  onOpen: () => void
  onErased: () => void
}

/** Shown instead of a setup that would leave another vault without a way in. */
export function DeviceInUse(props: DeviceInUseProps) {
  const { occupant, onOpen, onErased, ...position } = props
  const vault = occupant === 'vault'
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const erase = async () => {
    if (!sure) return setSure(true)
    setBusy(true)
    try {
      await client.eraseLocalVault()
      onErased()
    } catch (error) {
      setFailure(messageFor(error))
      setBusy(false)
    }
  }
  return (
    <Step
      title={vault ? 'There is a vault on this device' : 'Some uploads never finished'}
      {...position}
      footer={
        <>
          {failure && <ErrorText className="mb-2">{failure}</ErrorText>}
          <Button disabled={busy} onClick={onOpen}>
            {vault ? 'Open it with the recovery phrase' : 'Open that vault'}
          </Button>
          <Button variant="danger" disabled={busy} onClick={erase}>
            {sure ? 'Yes, delete all of it' : vault ? 'Delete that vault' : 'Delete them'}
          </Button>
        </>
      }
    >
      <p className="mt-3 text-[1.0625rem] leading-snug text-muted">
        {vault
          ? 'Its photos and videos are still here, encrypted. Your 24 words open it again.'
          : `${count(occupant, 'item')} of an earlier vault ${occupant === 1 ? 'is' : 'are'} still here, encrypted. Open that vault with its storage key and the 24 words, and the upload goes on.`}
      </p>
      {sure && (
        <p role="alert" className="mt-4 text-[1.0625rem] leading-snug text-light">
          This cannot be undone. Only your backups will still hold what is deleted.
        </p>
      )}
    </Step>
  )
}

export type RecoveryPlace = 'device' | 'storage' | File[]

/** Where the vault is that the recovery phrase should open. */
export function FindVault(
  props: Position & { failure: string | undefined; onChoose: (place: RecoveryPlace) => void },
) {
  const { failure, onChoose, ...position } = props
  const onDevice = useVaultOnDevice()
  const picker = useRef<HTMLInputElement>(null)
  return (
    <Step title="Where is your vault?" {...position}>
      <div className="mt-6 flex flex-col gap-3">
        {onDevice && (
          <Choice
            title="On this device"
            text="It is still here, but the PIN or the passkey no longer opens it."
            onClick={() => onChoose('device')}
          />
        )}
        <Choice
          title="In a storage bucket"
          text="Needs a storage key for this device."
          onClick={() => onChoose('storage')}
        />
        <Choice
          title="In a backup file"
          text={
            mayKeepVault ? 'Choose all files if the backup has several parts.' : NEEDS_INSTALLATION
          }
          disabled={!mayKeepVault}
          onClick={() => {
            expectSystemSheet()
            picker.current?.click()
          }}
        />
      </div>
      {failure && <ErrorText className="mt-4">{failure}</ErrorText>}
      <BackupPicker picker={picker} onChoose={onChoose} />
    </Step>
  )
}

interface BackupPickerProps {
  picker: React.RefObject<HTMLInputElement | null>
  onChoose: (files: File[]) => void
}

/** No `accept`: iOS would grey out files whose type it does not know. */
export function BackupPicker({ picker, onChoose }: BackupPickerProps) {
  return (
    <input
      ref={picker}
      type="file"
      multiple
      className="hidden"
      aria-label="Backup files"
      tabIndex={-1}
      onChange={({ target }) => {
        const files = [...(target.files ?? [])]
        target.value = ''
        if (files.length) onChoose(files)
      }}
    />
  )
}
